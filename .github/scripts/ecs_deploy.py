"""Deploy, roll back or scale one ECS environment of the CS Training app (MEG-347).

Commands (environment variables carry every input; nothing comes from argv
except the command name, so workflow inputs never reach a shell):

    deploy    register the family's latest task definition with the two new
              image tags and move the service to it (at least one task)
    rollback  move the service to an earlier revision of the same family
    scale     change only the task count (stg only: 0 or 1)

Every command checks that the task definition it registers or selects belongs
to this environment: family, execution/task roles, image repositories, secret
and log group must all carry ``<APP_PREFIX>-<DEPLOY_ENV>``. Then it waits
until the service runs only the expected revision and fails otherwise.

Standard library and the AWS CLI only. Never prints task definitions or
service descriptions (they hold settings and ARNs); messages that may carry
AWS text are scrubbed of 12-digit account IDs. Fails closed.
"""

import json
import os
import re
import subprocess
import sys
import tempfile
import time

ENVIRONMENTS = ("stg", "prd")
BRANCH = {"stg": "refs/heads/staging", "prd": "refs/heads/main"}
CONTAINERS = ("backend", "frontend")
PREFIX = re.compile(r"[a-z][a-z0-9-]{0,24}-cs-app")
REGION = re.compile(r"[a-z]{2}(?:-[a-z]+)+-[0-9]")
SHA = re.compile(r"[0-9a-f]{40}")
ACCOUNT = re.compile(r"[0-9]{12}")
REVISION = re.compile(r"[1-9][0-9]{0,5}")
# register-task-definition accepts these keys; describe adds read-only ones we drop.
REGISTER_KEYS = (
    "family", "taskRoleArn", "executionRoleArn", "networkMode", "containerDefinitions",
    "volumes", "placementConstraints", "requiresCompatibilities", "cpu", "memory",
    "pidMode", "ipcMode", "proxyConfiguration", "inferenceAccelerators",
    "ephemeralStorage", "runtimePlatform", "enableFaultInjection",
)
POLL_SECONDS = 15
WAIT_SECONDS = 25 * 60


class Stop(RuntimeError):
    """A safe, operator-readable failure."""


def require(condition, message):
    if not condition:
        raise Stop(message)


def scrub(text):
    return re.sub(r"(?<![0-9])[0-9]{12}(?![0-9])", "<account>", str(text))


class AwsCli:
    def __init__(self, region):
        self.region = region

    def __call__(self, *args):
        command = ["aws", *args, "--region", self.region, "--output", "json", "--no-cli-pager"]
        try:
            result = subprocess.run(command, capture_output=True, text=True, encoding="utf-8",
                                    errors="replace", timeout=120, check=False)
        except (OSError, subprocess.TimeoutExpired):
            raise Stop(f"AWS CLI {args[0]} {args[1]} did not run or timed out.") from None
        if result.returncode != 0:
            detail = scrub(result.stderr.strip().splitlines()[-1] if result.stderr.strip() else "no message")
            raise Stop(f"AWS CLI {args[0]} {args[1]} failed: {detail[:300]}")
        try:
            return json.loads(result.stdout or "{}")
        except ValueError:
            raise Stop(f"AWS CLI {args[0]} {args[1]} returned invalid JSON.") from None


class Context:
    def __init__(self, env, account):
        self.env = env["DEPLOY_ENV"]
        self.prefix = env["APP_PREFIX"]
        self.region = env["AWS_REGION"]
        self.account = account
        self.name = f"{self.prefix}-{self.env}"
        self.cluster = self.prefix
        self.service = self.name
        self.family = self.name
        self.registry = f"{account}.dkr.ecr.{self.region}.amazonaws.com"

    def repository(self, container):
        return f"{self.registry}/{self.name}-{container}"

    def family_arn(self, revision=None):
        base = f"arn:aws:ecs:{self.region}:{self.account}:task-definition/{self.family}"
        return base if revision is None else f"{base}:{revision}"


def check_inputs(env, command):
    require(env.get("DEPLOY_ENV") in ENVIRONMENTS, "DEPLOY_ENV must be stg or prd.")
    require(PREFIX.fullmatch(env.get("APP_PREFIX", "")), "APP_PREFIX must look like <owner>-cs-app.")
    require(REGION.fullmatch(env.get("AWS_REGION", "")), "AWS_REGION is missing or invalid.")
    # The GitHub Environment allows only this branch; check again so a misconfigured rule fails here.
    require(env.get("GITHUB_REF") == BRANCH[env["DEPLOY_ENV"]],
            f"{env['DEPLOY_ENV']} runs only from {BRANCH[env['DEPLOY_ENV']]}.")
    if command == "deploy":
        require(SHA.fullmatch(env.get("GITHUB_SHA", "")), "GITHUB_SHA must be a full commit SHA.")
        require(env.get("IMAGE_TAG") == env["GITHUB_SHA"], "IMAGE_TAG must equal the commit SHA being deployed.")
    if command == "scale":
        require(env["DEPLOY_ENV"] == "stg", "Scaling is for stg only; prd keeps one task (use rollback instead).")
        require(env.get("DESIRED_COUNT") in ("0", "1"), "DESIRED_COUNT must be 0 or 1.")
    if command == "rollback":
        revision = env.get("ROLLBACK_REVISION", "").strip()
        require(revision == "" or REVISION.fullmatch(revision), "ROLLBACK_REVISION must be empty or a revision number.")


def image_tag(ctx, container_def):
    name = container_def.get("name")
    image = container_def.get("image", "")
    repo = ctx.repository(name)
    require(isinstance(image, str) and image.startswith(repo + ":") and "@" not in image,
            f"Container {name} does not use this environment's repository.")
    tag = image[len(repo) + 1:]
    require(re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", tag), f"Container {name} has an invalid image tag.")
    return tag


def validate(ctx, task_def):
    """Raise unless every reference in the task definition belongs to this environment."""
    require(task_def.get("family") == ctx.family, "Task definition belongs to another family.")
    role = f"arn:aws:iam::{ctx.account}:role/{ctx.name}-"
    require(task_def.get("executionRoleArn") == role + "execution", "Execution role is not this environment's.")
    require(task_def.get("taskRoleArn") == role + "task", "Task role is not this environment's.")
    containers = task_def.get("containerDefinitions") or []
    require(sorted(c.get("name") for c in containers) == sorted(CONTAINERS),
            "Task definition must have exactly the backend and frontend containers.")
    secret = re.compile(rf"arn:aws:secretsmanager:{re.escape(ctx.region)}:{ctx.account}:secret:"
                        rf"{re.escape(ctx.name)}-[A-Za-z0-9]{{6}}:[A-Z0-9_]+::")
    tags = {}
    for container in containers:
        tags[container["name"]] = image_tag(ctx, container)
        for item in container.get("secrets") or []:
            require(secret.fullmatch(item.get("valueFrom", "")),
                    f"Container {container['name']} reads a secret that is not this environment's.")
        log = (container.get("logConfiguration") or {}).get("options") or {}
        require(log.get("awslogs-group") == f"/ecs/{ctx.name}",
                f"Container {container['name']} logs to another environment's group.")
    return tags


def describe_task_definition(aws, reference):
    result = aws("ecs", "describe-task-definition", "--task-definition", reference, "--include", "TAGS")
    task_def = result.get("taskDefinition") or {}
    require(task_def.get("status") == "ACTIVE", "Task definition is not ACTIVE.")
    return task_def, result.get("tags") or []


def describe_service(aws, ctx):
    result = aws("ecs", "describe-services", "--cluster", ctx.cluster, "--services", ctx.service)
    services = result.get("services") or []
    require(len(services) == 1 and services[0].get("serviceName") == ctx.service
            and services[0].get("status") == "ACTIVE", "Service is missing or not ACTIVE.")
    return services[0]


def revision_of(ctx, arn):
    match = re.fullmatch(re.escape(ctx.family_arn()) + r":([1-9][0-9]*)", arn or "")
    require(match, "The service runs a task definition outside this environment's family.")
    return int(match.group(1))


def register(aws, ctx, base, tags, image_tags):
    payload = {key: base[key] for key in REGISTER_KEYS if key in base}
    payload["containerDefinitions"] = [dict(c) for c in base["containerDefinitions"]]
    for container in payload["containerDefinitions"]:
        container["image"] = f"{ctx.repository(container['name'])}:{image_tags[container['name']]}"
    # Keep Owner/Environment tags (shared-account rule); AWS-reserved keys cannot be set.
    tags = [t for t in tags if not str(t.get("key", "")).startswith("aws:")]
    if tags:
        payload["tags"] = tags
    validate(ctx, payload)
    handle, path = tempfile.mkstemp(suffix=".json")
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            json.dump(payload, stream)
        result = aws("ecs", "register-task-definition", "--cli-input-json", "file://" + path)
    finally:
        os.remove(path)
    task_def = result.get("taskDefinition") or {}
    registered = validate(ctx, task_def)
    require(registered == image_tags, "Registered images differ from the requested ones.")
    arn = task_def.get("taskDefinitionArn", "")
    revision_of(ctx, arn)
    return arn


def wait_stable(aws, ctx, arn, desired, sleep=time.sleep, clock=time.monotonic):
    """Succeed only when the service runs `desired` tasks of exactly `arn` and nothing else."""
    deadline = clock() + WAIT_SECONDS
    last = None
    while True:
        service = describe_service(aws, ctx)
        deployments = service.get("deployments") or []
        primary = [d for d in deployments if d.get("status") == "PRIMARY"]
        require(len(primary) == 1, "Service has no single PRIMARY deployment.")
        primary = primary[0]
        require(primary.get("taskDefinition") == arn,
                "Another deployment replaced this one; this run is superseded.")
        rollout = primary.get("rolloutState", "")
        require(rollout != "FAILED", "Deployment failed (circuit breaker): " + recent_events(service))
        running = primary.get("runningCount")
        status = f"rollout={rollout} running={running}/{primary.get('desiredCount')} deployments={len(deployments)}"
        if status != last:
            print("ECS:", status)
            last = status
        if (rollout == "COMPLETED" and len(deployments) == 1 and service.get("desiredCount") == desired
                and primary.get("desiredCount") == desired and running == desired
                and service.get("runningCount") == desired):
            return
        require(clock() < deadline, "Service did not become stable in time: " + recent_events(service))
        sleep(POLL_SECONDS)


def recent_events(service):
    messages = [e.get("message", "") for e in (service.get("events") or [])[:3]]
    return scrub(" | ".join(m[:200] for m in messages)) or "no service events"


def update_service(aws, ctx, arn, desired):
    aws("ecs", "update-service", "--cluster", ctx.cluster, "--service", ctx.service,
        "--task-definition", arn, "--desired-count", str(desired))


def deploy(aws, ctx, env, sleep=time.sleep, clock=time.monotonic):
    service = describe_service(aws, ctx)
    revision_of(ctx, service.get("taskDefinition"))
    # The family's latest revision carries Terraform's newest settings; only the images change.
    base, tags = describe_task_definition(aws, ctx.family)
    validate(ctx, base)
    arn = register(aws, ctx, base, tags, {c: env["IMAGE_TAG"] for c in CONTAINERS})
    desired = max(int(service.get("desiredCount") or 0), 1)
    print(f"Registered {ctx.family}:{revision_of(ctx, arn)}; updating the service to {desired} task(s).")
    update_service(aws, ctx, arn, desired)
    wait_stable(aws, ctx, arn, desired, sleep, clock)
    return f"DEPLOYED {ctx.env} revision {revision_of(ctx, arn)} with image {env['IMAGE_TAG'][:12]}"


def released(ctx, task_def):
    """A revision is a rollback target only if both images are commit-SHA builds (never bootstrap)."""
    try:
        tags = validate(ctx, task_def)
    except Stop:
        return False
    return all(SHA.fullmatch(tag) for tag in tags.values())


def rollback_target(aws, ctx, current, requested):
    if requested:
        revision = int(requested)
        require(revision != current, "That revision is already running.")
        task_def, _ = describe_task_definition(aws, ctx.family_arn(revision))
        require(released(ctx, task_def), f"Revision {revision} is not a released build of this environment.")
        return task_def["taskDefinitionArn"]
    result = aws("ecs", "list-task-definitions", "--family-prefix", ctx.family,
                 "--status", "ACTIVE", "--sort", "DESC")
    for arn in result.get("taskDefinitionArns") or []:
        match = re.fullmatch(re.escape(ctx.family_arn()) + r":([1-9][0-9]*)", arn)
        if not match or int(match.group(1)) >= current:
            continue  # other families share the prefix; newer revisions are not rollbacks
        task_def, _ = describe_task_definition(aws, arn)
        if released(ctx, task_def):
            return arn
    raise Stop("No earlier released revision to roll back to.")


def rollback(aws, ctx, env, sleep=time.sleep, clock=time.monotonic):
    service = describe_service(aws, ctx)
    current = revision_of(ctx, service.get("taskDefinition"))
    arn = rollback_target(aws, ctx, current, env.get("ROLLBACK_REVISION", "").strip())
    desired = max(int(service.get("desiredCount") or 0), 1)
    print(f"Rolling back {ctx.family} from revision {current} to {revision_of(ctx, arn)}.")
    update_service(aws, ctx, arn, desired)
    wait_stable(aws, ctx, arn, desired, sleep, clock)
    return f"ROLLED_BACK {ctx.env} to revision {revision_of(ctx, arn)}"


def scale(aws, ctx, env, sleep=time.sleep, clock=time.monotonic):
    service = describe_service(aws, ctx)
    arn = service.get("taskDefinition")
    revision_of(ctx, arn)
    desired = int(env["DESIRED_COUNT"])
    if desired:
        task_def, _ = describe_task_definition(aws, arn)
        require(released(ctx, task_def), "The service's revision is not a released build; deploy first.")
    aws("ecs", "update-service", "--cluster", ctx.cluster, "--service", ctx.service,
        "--desired-count", str(desired))
    wait_stable(aws, ctx, arn, desired, sleep, clock)
    return f"SCALED {ctx.env} to {desired} task(s) on revision {revision_of(ctx, arn)}"


COMMANDS = {"deploy": deploy, "rollback": rollback, "scale": scale}


def run(command, env, aws, sleep=time.sleep, clock=time.monotonic):
    require(command in COMMANDS, "Command must be deploy, rollback or scale.")
    check_inputs(env, command)
    account = aws("sts", "get-caller-identity").get("Account", "")
    require(ACCOUNT.fullmatch(account), "Could not read the AWS account.")
    ctx = Context(env, account)
    return COMMANDS[command](aws, ctx, env, sleep, clock)


def main(argv=None, env=None, aws=None):
    argv = sys.argv[1:] if argv is None else argv
    env = os.environ if env is None else env
    try:
        require(len(argv) == 1, "Usage: ecs_deploy.py deploy|rollback|scale")
        if aws is None:
            require(REGION.fullmatch(env.get("AWS_REGION", "")), "AWS_REGION is missing or invalid.")
            aws = AwsCli(env["AWS_REGION"])
        message, code = run(argv[0], env, aws), 0
    except Stop as exc:
        message, code = "ECS_STOPPED: " + scrub(exc), 1
    except Exception as exc:  # fail closed without echoing AWS payloads
        message, code = f"ECS_STOPPED: unexpected {type(exc).__name__}.", 1
    print(message)
    summary = env.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as handle:
            handle.write(message + "\n")
    return code


if __name__ == "__main__":
    sys.exit(main())
