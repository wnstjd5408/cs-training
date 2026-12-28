"""Deploy, roll back or scale one ECS environment of the CS Training app (MEG-347).

Commands (environment variables carry every input; nothing comes from argv
except the command name, so workflow inputs never reach a shell):

    deploy    register the family's latest task definition with the two new
              image tags and move the service to it (at least one task)
    rollback  move the service to an earlier revision of the same family
    scale     change only the task count (stg only: 0 or 1)

A deploy refuses, before registering anything, a commit that is no longer the
head of its branch (a re-run of an old run, or a push that arrived during the
build); going back is App ops' job.

A task may also run a third container, postgrest (MEG-364). Terraform decides
whether it is there and which image it runs; a deploy keeps both as they are in
the latest revision. infra/app adds it together with the settings that point the
app at Aurora instead of Supabase. This script sees only the container, not
which database the app really uses. A deploy or rollback that adds or removes it
is refused while any task runs, because old and new tasks would write to
different databases. A rollback without a revision number never picks such a
revision. Going back to the tasks still serving after a failed deploy is allowed.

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
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

ENVIRONMENTS = ("stg", "prd")
BRANCH = {"stg": "refs/heads/staging", "prd": "refs/heads/main"}
CONTAINERS = ("backend", "frontend")  # built and tagged by every deploy
POSTGREST = "postgrest"  # optional; its image is pushed by hand and chosen by Terraform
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
# describe-services may show the previous PRIMARY for a moment right after update-service.
NEW_PRIMARY_GRACE_SECONDS = 120


class Stop(RuntimeError):
    """A safe, operator-readable failure."""


def require(condition, message):
    if not condition:
        raise Stop(message)


def owner_of(prefix):
    return prefix[: -len("-cs-app")] if PREFIX.fullmatch(prefix or "") else ""


def scrub(text, owner=""):
    """Hide ARNs, account IDs and the owner name (public log). Truncate only after this."""
    text = re.sub(r"arn:aws[a-z-]*:[^\s,;()\[\]\"']+", "<arn>", str(text))
    text = re.sub(r"(?<![0-9])[0-9]{12}(?![0-9])", "<account>", text)
    if owner:
        text = re.sub(re.escape(owner), "<owner>", text, flags=re.IGNORECASE)
    return text


class AwsCli:
    def __init__(self, region, owner=""):
        self.region = region
        self.owner = owner

    def __call__(self, *args):
        command = ["aws", *args, "--region", self.region, "--output", "json", "--no-cli-pager"]
        try:
            result = subprocess.run(command, capture_output=True, text=True, encoding="utf-8",
                                    errors="replace", timeout=120, check=False)
        except (OSError, subprocess.TimeoutExpired):
            raise Stop(f"AWS CLI {args[0]} {args[1]} did not run or timed out.") from None
        if result.returncode != 0:
            detail = result.stderr.strip().splitlines()[-1] if result.stderr.strip() else "no message"
            raise Stop(f"AWS CLI {args[0]} {args[1]} failed: {scrub(detail, self.owner)[:300]}")
        try:
            return json.loads(result.stdout or "{}")
        except ValueError:
            raise Stop(f"AWS CLI {args[0]} {args[1]} returned invalid JSON.") from None


class Context:
    def __init__(self, env, account):
        self.env = env["DEPLOY_ENV"]
        self.prefix = env["APP_PREFIX"]
        self.owner = owner_of(self.prefix)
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


def github_head(env):
    """Current SHA of the branch this run deploys from, read through the GitHub API."""
    repo = env.get("GITHUB_REPOSITORY", "")
    require(re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo), "GITHUB_REPOSITORY is missing.")
    require(env.get("GH_TOKEN"), "GH_TOKEN is missing (needed to refuse stale commits).")
    request = Request(f"https://api.github.com/repos/{repo}/git/ref/heads/{env['GITHUB_REF'].removeprefix('refs/heads/')}",
                      headers={"Authorization": "Bearer " + env["GH_TOKEN"], "Accept": "application/vnd.github+json",
                               "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "cs-app-deploy"})
    try:
        with urlopen(request, timeout=30) as response:
            return json.load(response)["object"]["sha"]
    except (HTTPError, URLError, TimeoutError, OSError, ValueError, KeyError, TypeError):
        raise Stop("Could not read the branch head from GitHub.") from None


def require_head(env, github):
    head = github(env)
    require(head == env["GITHUB_SHA"],
            f"STALE: {env['GITHUB_REF']} is now at {str(head)[:12]}, not {env['GITHUB_SHA'][:12]}. "
            "Only the branch head deploys; use App ops to roll back.")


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
    names = sorted(str(c.get("name")) for c in containers)
    require(names in (sorted(CONTAINERS), sorted((*CONTAINERS, POSTGREST))),
            "Task definition must have exactly the backend and frontend containers, plus postgrest when it is on.")
    secret = re.compile(rf"arn:aws:secretsmanager:{re.escape(ctx.region)}:{ctx.account}:secret:"
                        rf"{re.escape(ctx.name)}-[A-Za-z0-9]{{6}}:[A-Z0-9_]+::")
    # The database login secret has its own name (infra/nrag-aurora). Only postgrest may read it.
    db_secret = re.compile(rf"arn:aws:secretsmanager:{re.escape(ctx.region)}:{ctx.account}:secret:"
                           rf"{re.escape(ctx.owner)}-cs-db-authenticator-{ctx.env}-[A-Za-z0-9]{{6}}:password::")
    tags = {}
    for container in containers:
        tags[container["name"]] = image_tag(ctx, container)
        for item in container.get("secrets") or []:
            value_from = item.get("valueFrom", "")
            require(secret.fullmatch(value_from)
                    or (container["name"] == POSTGREST and db_secret.fullmatch(value_from)),
                    f"Container {container['name']} reads a secret that is not this environment's.")
        log = (container.get("logConfiguration") or {}).get("options") or {}
        require(log.get("awslogs-group") == f"/ecs/{ctx.name}",
                f"Container {container['name']} logs to another environment's group.")
    require(POSTGREST not in tags or SHA.fullmatch(tags[POSTGREST]), "The postgrest image is not a commit build.")
    return tags


def postgrest_state(names):
    """For the log: only what the task definition shows, not which database the app uses."""
    return "postgrest container: " + ("present" if POSTGREST in names else "absent")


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


def require_stopped_to_switch(aws, service, names, target_arn=None):
    """Refuse to add or remove postgrest while tasks run: old and new tasks would use different databases."""
    def busy(item):
        return any(int(item.get(key) or 0) > 0 for key in ("desiredCount", "runningCount", "pendingCount"))

    deployments = service.get("deployments") or []
    failed = any(d.get("status") == "PRIMARY" and d.get("rolloutState") == "FAILED" for d in deployments)
    if failed and any(d.get("status") == "ACTIVE" and d.get("taskDefinition") == target_arn
                      and int(d.get("runningCount") or 0) > 0 for d in deployments):
        return  # back to the tasks still serving
    live = {d.get("taskDefinition") for d in deployments if busy(d) or d.get("rolloutState") == "IN_PROGRESS"}
    if busy(service):
        live.add(service.get("taskDefinition"))
    for arn in sorted(live):
        # A running revision may be INACTIVE (Terraform deregisters the ones it replaces), so do not require ACTIVE.
        result = aws("ecs", "describe-task-definition", "--task-definition", arn)
        running = [c.get("name") for c in (result.get("taskDefinition") or {}).get("containerDefinitions") or []]
        require((POSTGREST in running) == (POSTGREST in names),
                "This adds or removes the postgrest container while tasks or a deployment are still active. Old and "
                "new tasks would use different databases. Stop the service (0 tasks) first; if it is already at 0, "
                "wait until the deployment in progress finishes. See infra/README.md.")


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
    started = clock()
    deadline = started + WAIT_SECONDS
    seen_new = False
    last = None
    while True:
        service = describe_service(aws, ctx)
        deployments = service.get("deployments") or []
        if desired == 0:
            # Stopping: a FAILED rollout from an earlier deploy must not fail the stop.
            status = f"running={service.get('runningCount')} pending={service.get('pendingCount')} desired=0"
            if status != last:
                print("ECS:", status)
                last = status
            if (service.get("desiredCount") == 0 and service.get("runningCount") == 0
                    and service.get("pendingCount", 0) == 0):
                return
            require(clock() < deadline, "Service did not stop in time: " + recent_events(ctx, service))
            sleep(POLL_SECONDS)
            continue
        primary = [d for d in deployments if d.get("status") == "PRIMARY"]
        require(len(primary) == 1, "Service has no single PRIMARY deployment.")
        primary = primary[0]
        if primary.get("taskDefinition") != arn:
            require(not seen_new and clock() < started + NEW_PRIMARY_GRACE_SECONDS,
                    "Another deployment replaced this one; this run is superseded.")
            sleep(POLL_SECONDS)
            continue
        seen_new = True
        rollout = primary.get("rolloutState", "")
        require(rollout != "FAILED", "Deployment failed (circuit breaker): " + recent_events(ctx, service))
        running = primary.get("runningCount")
        status = f"rollout={rollout} running={running}/{primary.get('desiredCount')} deployments={len(deployments)}"
        if status != last:
            print("ECS:", status)
            last = status
        if (rollout == "COMPLETED" and len(deployments) == 1 and service.get("desiredCount") == desired
                and primary.get("desiredCount") == desired and running == desired
                and service.get("runningCount") == desired):
            return
        require(clock() < deadline, "Service did not become stable in time: " + recent_events(ctx, service))
        sleep(POLL_SECONDS)


def recent_events(ctx, service):
    messages = [scrub(e.get("message", ""), ctx.owner)[:200] for e in (service.get("events") or [])[:3]]
    return " | ".join(messages) or "no service events"


def update_service(aws, ctx, arn, desired):
    aws("ecs", "update-service", "--cluster", ctx.cluster, "--service", ctx.service,
        "--task-definition", arn, "--desired-count", str(desired))


def deploy(aws, ctx, env, sleep=time.sleep, clock=time.monotonic, github=github_head):
    service = describe_service(aws, ctx)
    revision_of(ctx, service.get("taskDefinition"))
    # The family's latest revision carries Terraform's newest settings; only the two built images change.
    base, tags = describe_task_definition(aws, ctx.family)
    image_tags = {**validate(ctx, base), **{c: env["IMAGE_TAG"] for c in CONTAINERS}}
    require_stopped_to_switch(aws, service, image_tags)
    # Check right before registering: a stale run must not leave a never-served revision that
    # rollback could later pick. A push that lands after this point deploys in its own run.
    require_head(env, github)
    arn = register(aws, ctx, base, tags, image_tags)
    desired = max(int(service.get("desiredCount") or 0), 1)
    print(f"Registered {ctx.family}:{revision_of(ctx, arn)} ({postgrest_state(image_tags)}); "
          f"updating the service to {desired} task(s).")
    update_service(aws, ctx, arn, desired)
    wait_stable(aws, ctx, arn, desired, sleep, clock)
    return f"DEPLOYED {ctx.env} revision {revision_of(ctx, arn)} with image {env['IMAGE_TAG'][:12]}"


def released(ctx, task_def):
    """A revision is a rollback target only if all its images are commit-SHA builds (never bootstrap)."""
    try:
        tags = validate(ctx, task_def)
    except Stop:
        return False
    return all(SHA.fullmatch(tag) for tag in tags.values())


def rollback_target(aws, ctx, service, requested):
    current_arn = service.get("taskDefinition")
    current = revision_of(ctx, current_arn)
    if requested:
        revision = int(requested)
        require(revision != current, "That revision is already running.")
        task_def, _ = describe_task_definition(aws, ctx.family_arn(revision))
        require(released(ctx, task_def), f"Revision {revision} is not a released build of this environment.")
        return task_def["taskDefinitionArn"]
    deployments = service.get("deployments") or []
    primary = next((d for d in deployments if d.get("status") == "PRIMARY"), {})
    if primary.get("rolloutState") == "FAILED":
        # The failed revision never took over; the tasks still serving run the version to keep.
        for active in deployments:
            arn = active.get("taskDefinition", "")
            if active.get("status") == "ACTIVE" and (active.get("runningCount") or 0) > 0 and arn != current_arn:
                revision_of(ctx, arn)
                task_def, _ = describe_task_definition(aws, arn)
                if released(ctx, task_def):
                    return arn
        raise Stop("The last deployment failed and no older tasks are running; give the revision number.")
    current_def, _ = describe_task_definition(aws, current_arn)
    current_tags = validate(ctx, current_def)
    result = aws("ecs", "list-task-definitions", "--family-prefix", ctx.family,
                 "--status", "ACTIVE", "--sort", "DESC")
    for arn in result.get("taskDefinitionArns") or []:
        match = re.fullmatch(re.escape(ctx.family_arn()) + r":([1-9][0-9]*)", arn)
        if not match or int(match.group(1)) >= current:
            continue  # other families share the prefix; newer revisions are not rollbacks
        task_def, _ = describe_task_definition(aws, arn)
        if not released(ctx, task_def):
            continue
        # A re-run deploy registers the same images again; that is not an earlier version.
        # A revision that adds or removes postgrest is skipped too: only a person who names it may switch.
        tags = validate(ctx, task_def)
        if tags != current_tags and (POSTGREST in tags) == (POSTGREST in current_tags):
            return arn
    raise Stop("No earlier released revision with different images and the same containers; give the revision number.")


def rollback(aws, ctx, env, sleep=time.sleep, clock=time.monotonic, github=None):
    service = describe_service(aws, ctx)
    current = revision_of(ctx, service.get("taskDefinition"))
    arn = rollback_target(aws, ctx, service, env.get("ROLLBACK_REVISION", "").strip())
    desired = max(int(service.get("desiredCount") or 0), 1)
    target, _ = describe_task_definition(aws, arn)
    names = validate(ctx, target)
    require_stopped_to_switch(aws, service, names, arn)
    print(f"Rolling back {ctx.family} from revision {current} to {revision_of(ctx, arn)} "
          f"({postgrest_state(names)}).")
    update_service(aws, ctx, arn, desired)
    wait_stable(aws, ctx, arn, desired, sleep, clock)
    return f"ROLLED_BACK {ctx.env} to revision {revision_of(ctx, arn)}"


def scale(aws, ctx, env, sleep=time.sleep, clock=time.monotonic, github=None):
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


def run(command, env, aws, sleep=time.sleep, clock=time.monotonic, github=github_head):
    require(command in COMMANDS, "Command must be deploy, rollback or scale.")
    check_inputs(env, command)
    account = aws("sts", "get-caller-identity").get("Account", "")
    require(ACCOUNT.fullmatch(account), "Could not read the AWS account.")
    ctx = Context(env, account)
    return COMMANDS[command](aws, ctx, env, sleep, clock, github)


def main(argv=None, env=None, aws=None, github=github_head):
    argv = sys.argv[1:] if argv is None else argv
    env = os.environ if env is None else env
    try:
        require(len(argv) == 1, "Usage: ecs_deploy.py deploy|rollback|scale")
        if aws is None:
            require(REGION.fullmatch(env.get("AWS_REGION", "")), "AWS_REGION is missing or invalid.")
            aws = AwsCli(env["AWS_REGION"], owner_of(env.get("APP_PREFIX", "")))
        message, code = run(argv[0], env, aws, github=github), 0
    except Stop as exc:
        message, code = "ECS_STOPPED: " + scrub(exc, owner_of(env.get("APP_PREFIX", ""))), 1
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
