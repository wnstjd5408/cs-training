"""Local tests for ecs_deploy.py with a fake AWS CLI (MEG-347 AC-3, AC-4)."""

import copy
import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout

import ecs_deploy as d

ACCOUNT = "111122223333"
REGION = "ap-northeast-2"
PREFIX = "tester-cs-app"
SHA = "a" * 40
OLD_SHA = "b" * 40
REST_SHA = "c" * 40
REGISTRY = f"{ACCOUNT}.dkr.ecr.{REGION}.amazonaws.com"


def env_for(command="deploy", deploy_env="stg", **extra):
    env = {
        "DEPLOY_ENV": deploy_env, "APP_PREFIX": PREFIX, "AWS_REGION": REGION,
        "GITHUB_REF": d.BRANCH[deploy_env], "GITHUB_SHA": SHA, "IMAGE_TAG": SHA,
        "GITHUB_REPOSITORY": "example/cs", "GH_TOKEN": "x",
    }
    if command == "scale":
        env["DESIRED_COUNT"] = "0"
    env.update(extra)
    return env


def task_def(revision, tag="bootstrap", deploy_env="stg", **overrides):
    name = f"{PREFIX}-{deploy_env}"
    secret = f"arn:aws:secretsmanager:{REGION}:{ACCOUNT}:secret:{name}-AbC123"

    def container(kind):
        return {
            "name": kind, "image": f"{REGISTRY}/{name}-{kind}:{tag}", "essential": True,
            "secrets": [{"name": "SUPABASE_SECRET_KEY", "valueFrom": f"{secret}:SUPABASE_SECRET_KEY::"}],
            "logConfiguration": {"logDriver": "awslogs", "options": {"awslogs-group": f"/ecs/{name}"}},
        }

    body = {
        "taskDefinitionArn": f"arn:aws:ecs:{REGION}:{ACCOUNT}:task-definition/{name}:{revision}",
        "family": name, "revision": revision, "status": "ACTIVE",
        "executionRoleArn": f"arn:aws:iam::{ACCOUNT}:role/{name}-execution",
        "taskRoleArn": f"arn:aws:iam::{ACCOUNT}:role/{name}-task",
        "networkMode": "awsvpc", "requiresCompatibilities": ["FARGATE"], "cpu": "512", "memory": "1024",
        "containerDefinitions": [container("backend"), container("frontend")],
        "compatibilities": ["EC2", "FARGATE"], "requiresAttributes": [{"name": "x"}],
        "registeredAt": "2026-12-22T00:00:00Z", "registeredBy": "someone",
    }
    body.update(overrides)
    return body


def with_postgrest(definition, tag=REST_SHA, deploy_env="stg"):
    """The same revision with the third container that infra/app adds when postgrest_image_tags is set."""
    name = f"{PREFIX}-{deploy_env}"
    secrets = f"arn:aws:secretsmanager:{REGION}:{ACCOUNT}:secret:"
    definition["containerDefinitions"].append({
        "name": "postgrest", "image": f"{REGISTRY}/{name}-postgrest:{tag}", "essential": True,
        "secrets": [
            {"name": "PGPASSWORD", "valueFrom": f"{secrets}tester-cs-db-authenticator-{deploy_env}-AbC123:password::"},
            {"name": "PGRST_JWT_SECRET", "valueFrom": f"{secrets}{name}-AbC123:PGRST_JWT_SECRET::"}],
        "logConfiguration": {"logDriver": "awslogs", "options": {"awslogs-group": f"/ecs/{name}"}},
    })
    return definition


class FakeAws:
    """A tiny ECS: task definition revisions, one service, deployments that settle after a few polls."""

    def __init__(self, deploy_env="stg", revisions=None, desired=0, current=1, settle_polls=2):
        self.deploy_env = deploy_env
        self.family = f"{PREFIX}-{deploy_env}"
        self.revisions = revisions or {1: task_def(1, deploy_env=deploy_env)}
        self.tags = [{"key": "Owner", "value": "tester"}, {"key": "aws:cloudformation:x", "value": "y"}]
        self.desired = desired
        self.current = self.arn(current)
        self.settle_polls = settle_polls
        self.polls_left = 0
        self.calls = []
        self.registered = []
        self.rollout = "COMPLETED"
        self.fail_rollout = False
        self.never_settle = False
        self.linger_old = False
        self.lag_polls = 0  # polls right after update-service that still show the previous PRIMARY
        self.previous = None
        self.override_deployments = None
        self.supersede_with = None
        self.events = [{"message": f"(service x) failed to launch a task in account {ACCOUNT}"}]
        self.mangle_registration = None

    def arn(self, revision, family=None):
        return f"arn:aws:ecs:{REGION}:{ACCOUNT}:task-definition/{family or self.family}:{revision}"

    def __call__(self, *args):
        self.calls.append(args)
        key = (args[0], args[1])
        option = {args[i]: args[i + 1] for i in range(2, len(args) - 1) if args[i].startswith("--")}
        if key == ("sts", "get-caller-identity"):
            return {"Account": ACCOUNT}
        if key == ("ecs", "describe-services"):
            return self.describe_services()
        if key == ("ecs", "describe-task-definition"):
            ref = option["--task-definition"]
            revision = max(self.revisions) if ref == self.family else int(ref.rsplit(":", 1)[1])
            return {"taskDefinition": copy.deepcopy(self.revisions[revision]), "tags": copy.deepcopy(self.tags)}
        if key == ("ecs", "register-task-definition"):
            path = option["--cli-input-json"].removeprefix("file://")
            with open(path, encoding="utf-8") as stream:
                payload = json.load(stream)
            self.registered.append(payload)
            revision = max(self.revisions) + 1
            stored = dict(copy.deepcopy(payload), revision=revision, status="ACTIVE",
                          taskDefinitionArn=self.arn(revision))
            stored.pop("tags", None)
            if self.mangle_registration:
                self.mangle_registration(stored)
            self.revisions[revision] = stored
            return {"taskDefinition": copy.deepcopy(stored), "tags": payload.get("tags", [])}
        if key == ("ecs", "update-service"):
            if "--task-definition" in option:
                self.previous = self.current
                self.current = option["--task-definition"]
                self.rollout = "IN_PROGRESS"
                self.override_deployments = None
            self.desired = int(option["--desired-count"])
            self.polls_left = self.settle_polls
            return {}
        if key == ("ecs", "list-task-definitions"):
            arns = [self.arn(r) for r in sorted(self.revisions, reverse=True)]
            arns.insert(1, self.arn(99, family=self.family + "-other"))  # shares the prefix
            return {"taskDefinitionArns": arns}
        raise AssertionError(f"unexpected AWS call {args}")

    def describe_services(self):
        if self.override_deployments is not None:
            running = sum(x.get("runningCount", 0) for x in self.override_deployments)
            return {"services": [{
                "serviceName": self.family, "status": "ACTIVE", "taskDefinition": self.current,
                "desiredCount": self.desired, "runningCount": running, "pendingCount": 0,
                "deployments": copy.deepcopy(self.override_deployments), "events": self.events}]}
        shown = self.current
        if self.lag_polls > 0 and self.previous:
            self.lag_polls -= 1
            shown = self.previous
        primary = {"status": "PRIMARY", "taskDefinition": self.supersede_with or shown,
                   "desiredCount": self.desired, "rolloutState": self.rollout}
        deployments = [primary]
        if self.fail_rollout and self.rollout == "IN_PROGRESS":
            primary["rolloutState"] = "FAILED"
        if self.polls_left > 0 or self.never_settle:
            self.polls_left -= 1
            primary["runningCount"] = 0
            deployments.append({"status": "ACTIVE", "taskDefinition": self.arn(1)})
        else:
            if self.rollout == "IN_PROGRESS" and not self.fail_rollout:
                self.rollout = primary["rolloutState"] = "COMPLETED"
            primary["runningCount"] = self.desired
            if self.linger_old:  # new tasks are up but the old deployment has not drained
                deployments.append({"status": "ACTIVE", "taskDefinition": self.arn(1)})
        running = primary["runningCount"]
        return {"services": [{
            "serviceName": self.family, "status": "ACTIVE", "taskDefinition": self.current,
            "desiredCount": self.desired, "runningCount": running, "pendingCount": 0, "deployments": deployments,
            "events": self.events,
        }]}

    def ops(self):
        return [c[:2] for c in self.calls]


class Clock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


def head_at(sha):
    return lambda env: sha


def run(command, env, aws, github=head_at(SHA)):
    clock = Clock()
    with redirect_stdout(io.StringIO()) as out:
        result = d.run(command, env, aws, sleep=clock.sleep, clock=clock, github=github)
    return result, out.getvalue()


class DeployTest(unittest.TestCase):
    def test_deploys_both_images_and_waits_for_the_new_revision(self):
        aws = FakeAws()
        result, out = run("deploy", env_for(), aws)
        self.assertIn("DEPLOYED stg revision 2", result)
        payload = aws.registered[0]
        self.assertEqual({c["name"]: c["image"] for c in payload["containerDefinitions"]},
                         {k: f"{REGISTRY}/{PREFIX}-stg-{k}:{SHA}" for k in ("backend", "frontend")})
        self.assertEqual(aws.current, aws.arn(2))
        self.assertEqual(aws.desired, 1)  # raised from 0 so E2E has a task
        self.assertNotIn(ACCOUNT, out)

    def test_registration_drops_read_only_fields_and_reserved_tags(self):
        aws = FakeAws()
        run("deploy", env_for(), aws)
        payload = aws.registered[0]
        for key in ("taskDefinitionArn", "revision", "status", "compatibilities",
                    "requiresAttributes", "registeredAt", "registeredBy"):
            self.assertNotIn(key, payload)
        self.assertEqual(payload["tags"], [{"key": "Owner", "value": "tester"}])
        self.assertEqual(payload["cpu"], "512")

    def test_bases_the_new_revision_on_the_latest_family_revision(self):
        newest = task_def(3, cpu="1024")
        aws = FakeAws(revisions={1: task_def(1), 3: newest}, current=1)
        run("deploy", env_for(), aws)
        self.assertEqual(aws.registered[0]["cpu"], "1024")

    def test_keeps_a_larger_task_count(self):
        aws = FakeAws(desired=2)
        run("deploy", env_for(), aws)
        self.assertEqual(aws.desired, 2)

    def assert_refused_before_register(self, base, message):
        aws = FakeAws(revisions={1: base})
        with self.assertRaisesRegex(d.Stop, message):
            run("deploy", env_for(), aws)
        self.assertEqual(aws.registered, [])
        self.assertNotIn(("ecs", "update-service"), aws.ops())

    def test_refuses_another_environments_execution_role(self):
        base = task_def(1, executionRoleArn=f"arn:aws:iam::{ACCOUNT}:role/{PREFIX}-prd-execution")
        self.assert_refused_before_register(base, "Execution role")

    def test_refuses_another_environments_task_role(self):
        base = task_def(1, taskRoleArn=f"arn:aws:iam::{ACCOUNT}:role/{PREFIX}-prd-task")
        self.assert_refused_before_register(base, "Task role")

    def test_refuses_another_family(self):
        self.assert_refused_before_register(task_def(1, family=f"{PREFIX}-prd"), "another family")

    def test_refuses_another_environments_repository(self):
        base = task_def(1)
        base["containerDefinitions"][0]["image"] = f"{REGISTRY}/{PREFIX}-prd-backend:bootstrap"
        self.assert_refused_before_register(base, "repository")

    def test_refuses_an_image_pinned_by_digest(self):
        base = task_def(1)
        base["containerDefinitions"][1]["image"] = f"{REGISTRY}/{PREFIX}-stg-frontend@sha256:" + "0" * 64
        self.assert_refused_before_register(base, "repository")

    def test_refuses_another_environments_secret(self):
        base = task_def(1)
        base["containerDefinitions"][0]["secrets"][0]["valueFrom"] = (
            f"arn:aws:secretsmanager:{REGION}:{ACCOUNT}:secret:{PREFIX}-prd-AbC123:SUPABASE_SECRET_KEY::")
        self.assert_refused_before_register(base, "secret")

    def test_refuses_another_environments_log_group(self):
        base = task_def(1)
        base["containerDefinitions"][1]["logConfiguration"]["options"]["awslogs-group"] = f"/ecs/{PREFIX}-prd"
        self.assert_refused_before_register(base, "log")

    def test_refuses_an_extra_container(self):
        base = task_def(1)
        base["containerDefinitions"].append(dict(base["containerDefinitions"][0], name="sidecar"))
        self.assert_refused_before_register(base, "exactly the backend and frontend")

    def test_fails_when_aws_registers_different_images(self):
        aws = FakeAws()
        aws.mangle_registration = lambda stored: stored["containerDefinitions"][0].update(
            image=f"{REGISTRY}/{PREFIX}-stg-backend:{OLD_SHA}")
        with self.assertRaisesRegex(d.Stop, "differ"):
            run("deploy", env_for(), aws)
        self.assertNotIn(("ecs", "update-service"), aws.ops())

    def test_fails_when_the_circuit_breaker_stops_the_rollout(self):
        aws = FakeAws()
        aws.fail_rollout = True
        with self.assertRaises(d.Stop) as caught:
            run("deploy", env_for(), aws)
        self.assertIn("circuit breaker", str(caught.exception))

    def test_fails_when_the_service_never_settles(self):
        aws = FakeAws()
        aws.never_settle = True
        with self.assertRaisesRegex(d.Stop, "did not become stable"):
            run("deploy", env_for(), aws)

    def test_waits_until_the_old_deployment_has_drained(self):
        aws = FakeAws()
        aws.linger_old = True
        with self.assertRaisesRegex(d.Stop, "did not become stable"):
            run("deploy", env_for(), aws)

    def test_refuses_a_commit_that_is_no_longer_the_branch_head(self):
        aws = FakeAws()
        with self.assertRaisesRegex(d.Stop, "STALE"):
            run("deploy", env_for(), aws, github=head_at(OLD_SHA))
        self.assertEqual(aws.registered, [])
        self.assertNotIn(("ecs", "update-service"), aws.ops())

    def test_checks_the_head_once_right_before_registering(self):
        checks = []

        def github(env):
            checks.append(len(aws.registered))
            return SHA

        aws = FakeAws()
        run("deploy", env_for(), aws, github=github)
        self.assertEqual(checks, [0])  # exactly one check, before anything is registered

    def test_tolerates_a_late_primary_right_after_the_update(self):
        aws = FakeAws()
        aws.lag_polls = 2
        result, _ = run("deploy", env_for(), aws)
        self.assertIn("DEPLOYED", result)

    def test_failure_events_hide_arns_owner_and_account(self):
        aws = FakeAws()
        aws.fail_rollout = True
        aws.events = [{"message": "(service tester-cs-app-stg) (port 8080) is unhealthy in (target-group "
                                  f"arn:aws:elasticloadbalancing:{REGION}:{ACCOUNT}:targetgroup/tester-cs-stg/0123abcd) "
                                  "due to (reason Health checks failed)." + "x" * 150}]
        with self.assertRaises(d.Stop) as caught:
            run("deploy", env_for(), aws)
        message = str(caught.exception)
        self.assertNotIn("tester", message)
        self.assertNotIn(ACCOUNT, message)
        self.assertIn("<arn>", message)
        self.assertIn("Health checks failed", message)

    def test_fails_when_another_deployment_takes_over(self):
        aws = FakeAws()
        aws.supersede_with = aws.arn(7)
        with self.assertRaisesRegex(d.Stop, "superseded"):
            run("deploy", env_for(), aws)

    def test_refuses_a_service_running_another_family(self):
        aws = FakeAws()
        aws.current = aws.arn(1, family=f"{PREFIX}-prd")
        with self.assertRaisesRegex(d.Stop, "outside this environment"):
            run("deploy", env_for(), aws)
        self.assertEqual(aws.registered, [])

    def test_prd_deploy_uses_prd_names(self):
        aws = FakeAws(deploy_env="prd", desired=1)
        result, _ = run("deploy", env_for(deploy_env="prd"), aws)
        self.assertIn("DEPLOYED prd", result)
        self.assertTrue(all(f"{PREFIX}-prd-" in c["image"] for c in aws.registered[0]["containerDefinitions"]))


class PostgrestDeployTest(unittest.TestCase):
    def test_deploy_keeps_the_postgrest_image_terraform_chose(self):
        aws = FakeAws(revisions={1: with_postgrest(task_def(1))})
        result, out = run("deploy", env_for(), aws)
        self.assertIn("DEPLOYED stg revision 2", result)
        self.assertIn("postgrest container: present", out)
        self.assertNotIn("database", out)  # the script does not know which database the app uses
        self.assertEqual({c["name"]: c["image"].rsplit(":", 1)[1] for c in aws.registered[0]["containerDefinitions"]},
                         {"backend": SHA, "frontend": SHA, "postgrest": REST_SHA})

    def switches(self):
        """(name, running revision, latest revision, containers after a deploy) for turning postgrest on and off."""
        plain, rest = task_def(2, tag=OLD_SHA), with_postgrest(task_def(2, tag=OLD_SHA))
        yield "on", plain, with_postgrest(task_def(3)), ["backend", "frontend", "postgrest"]
        yield "off", rest, task_def(3), ["backend", "frontend"]

    def test_the_switch_takes_effect_on_the_next_deploy_of_a_stopped_service(self):
        for name, running, newest, names in self.switches():
            with self.subTest(name):
                aws = FakeAws(revisions={2: running, 3: newest}, current=2, desired=0)
                run("deploy", env_for(), aws)
                self.assertEqual([c["name"] for c in aws.registered[0]["containerDefinitions"]], names)
                self.assertEqual(aws.desired, 1)

    def test_the_switch_is_refused_before_registering_while_tasks_run(self):
        for name, running, newest, _ in self.switches():
            for status in ("ACTIVE", "INACTIVE"):  # Terraform deregisters the revisions it replaces
                with self.subTest(name, status=status):
                    aws = FakeAws(revisions={2: dict(running, status=status), 3: newest}, current=2, desired=1)
                    with self.assertRaisesRegex(d.Stop, "Stop the service"):
                        run("deploy", env_for(), aws)
                    self.assertEqual(aws.registered, [])
                    self.assertNotIn(("ecs", "update-service"), aws.ops())

    def test_every_count_and_an_unfinished_rollout_block_the_switch(self):
        cases = {
            "desired": {"desiredCount": 1}, "running": {"runningCount": 1}, "pending": {"pendingCount": 1},
            "in progress": {"rolloutState": "IN_PROGRESS"},
        }
        for name, state in cases.items():
            for status in ("PRIMARY", "ACTIVE"):
                with self.subTest(name, status=status):
                    aws = FakeAws(revisions={2: task_def(2, tag=OLD_SHA), 3: with_postgrest(task_def(3))}, current=2)
                    aws.override_deployments = [{"status": status, "taskDefinition": aws.arn(2), **state}]
                    with self.assertRaisesRegex(d.Stop, "Stop the service"):
                        run("deploy", env_for(), aws)
                    self.assertEqual(aws.registered, [])

    def test_service_level_counts_alone_block_the_switch(self):
        names = ("backend", "frontend", "postgrest")
        for key in ("desiredCount", "runningCount", "pendingCount"):
            with self.subTest(key):
                aws = FakeAws()
                with self.assertRaisesRegex(d.Stop, "Stop the service"):
                    d.require_stopped_to_switch(aws, {"taskDefinition": aws.arn(1), key: 1}, names)

    def test_a_failed_switch_blocks_another_try_while_old_tasks_run(self):
        aws = FakeAws(revisions={1: task_def(1, tag=OLD_SHA), 2: with_postgrest(task_def(2, tag=SHA))},
                      current=2, desired=1)
        aws.override_deployments = [
            {"status": "PRIMARY", "taskDefinition": aws.arn(2), "rolloutState": "FAILED", "runningCount": 0},
            {"status": "ACTIVE", "taskDefinition": aws.arn(1), "runningCount": 1},
        ]
        with self.assertRaisesRegex(d.Stop, "Stop the service"):
            run("deploy", env_for(), aws)
        self.assertEqual(aws.registered, [])

    def test_deploys_without_a_switch_keep_working_on_running_tasks(self):
        for name, add in (("off", lambda definition: definition), ("on", with_postgrest)):
            for status in ("ACTIVE", "INACTIVE"):
                with self.subTest(name, status=status):
                    aws = FakeAws(revisions={2: add(task_def(2, tag=OLD_SHA, status=status)), 3: add(task_def(3))},
                                  current=2, desired=1)
                    result, _ = run("deploy", env_for(), aws)
                    self.assertIn("DEPLOYED stg revision 4", result)

    def assert_refused(self, change, message):
        base = with_postgrest(task_def(1))
        containers = base["containerDefinitions"]
        change({c["name"]: c for c in containers}, containers)
        aws = FakeAws(revisions={1: base})
        with self.assertRaisesRegex(d.Stop, message):
            run("deploy", env_for(), aws)
        self.assertEqual(aws.registered, [])
        self.assertNotIn(("ecs", "update-service"), aws.ops())

    def test_refuses_an_unknown_missing_or_repeated_container(self):
        message = "exactly the backend and frontend"
        self.assert_refused(lambda c, every: c["postgrest"].update(name="sidecar"), message)
        self.assert_refused(lambda c, every: every.append(dict(c["postgrest"], name="sidecar")), message)
        self.assert_refused(lambda c, every: every.append(dict(c["postgrest"])), message)
        self.assert_refused(lambda c, every: every.remove(c["frontend"]), message)

    def test_refuses_another_repository_or_an_image_that_is_not_a_commit_build(self):
        def image(value):
            return lambda c, every: c["postgrest"].update(image=value)

        self.assert_refused(image("postgrest/postgrest:v16.8"), "repository")
        self.assert_refused(image(f"{REGISTRY}/{PREFIX}-prd-postgrest:{REST_SHA}"), "repository")
        self.assert_refused(image(f"{REGISTRY}/{PREFIX}-stg-postgrest:bootstrap"), "not a commit build")

    def test_only_postgrest_reads_only_its_own_login_secret(self):
        def read(container, secret):
            value = f"arn:aws:secretsmanager:{REGION}:{ACCOUNT}:secret:{secret}"
            return lambda c, every: c[container].update(secrets=[{"name": "PGPASSWORD", "valueFrom": value}])

        self.assert_refused(read("backend", "tester-cs-db-authenticator-stg-AbC123:password::"), "backend reads a secret")
        for secret in ("tester-cs-db-authenticator-prd-AbC123:password::", "tester-cs-db-owner-stg-AbC123:password::",
                       "other-cs-db-authenticator-stg-AbC123:password::", "tester-cs-db-authenticator-stg-AbC123"):
            with self.subTest(secret):
                self.assert_refused(read("postgrest", secret), "postgrest reads a secret")

    def test_prd_uses_prd_names(self):
        base = with_postgrest(task_def(1, deploy_env="prd"), deploy_env="prd")
        result, _ = run("deploy", env_for(deploy_env="prd"), FakeAws(deploy_env="prd", revisions={1: base}))
        self.assertIn("DEPLOYED prd", result)


class InputTest(unittest.TestCase):
    def assert_refused_without_aws(self, command, env, message):
        aws = FakeAws()
        with self.assertRaisesRegex(d.Stop, message):
            run(command, env, aws)
        self.assertEqual(aws.calls, [])

    def test_stg_only_from_staging(self):
        self.assert_refused_without_aws("deploy", env_for(GITHUB_REF="refs/heads/main"), "only from refs/heads/staging")

    def test_prd_only_from_main(self):
        self.assert_refused_without_aws("deploy", env_for(deploy_env="prd", GITHUB_REF="refs/heads/staging"),
                                        "only from refs/heads/main")

    def test_image_tag_must_be_the_commit(self):
        self.assert_refused_without_aws("deploy", env_for(IMAGE_TAG=OLD_SHA), "IMAGE_TAG")

    def test_unknown_environment(self):
        self.assert_refused_without_aws("deploy", env_for(DEPLOY_ENV="dev"), "stg or prd")

    def test_invalid_prefix(self):
        self.assert_refused_without_aws("deploy", env_for(APP_PREFIX="Tester-app"), "APP_PREFIX")

    def test_unknown_command(self):
        self.assert_refused_without_aws("destroy", env_for(), "Command")

    def test_rollback_revision_must_be_a_number(self):
        self.assert_refused_without_aws("rollback", env_for("rollback", ROLLBACK_REVISION="1; rm"), "ROLLBACK_REVISION")

    def test_scale_is_stg_only(self):
        self.assert_refused_without_aws("scale", env_for("scale", deploy_env="prd"), "stg only")

    def test_scale_count_is_zero_or_one(self):
        self.assert_refused_without_aws("scale", env_for("scale", DESIRED_COUNT="3"), "0 or 1")


def released_history():
    return {1: task_def(1), 2: task_def(2, tag=OLD_SHA), 3: task_def(3, tag="bootstrap"),
            4: task_def(4, tag=SHA)}


class RollbackTest(unittest.TestCase):
    def test_picks_the_newest_released_revision_below_the_current_one(self):
        aws = FakeAws(revisions=released_history(), current=4, desired=1)
        result, _ = run("rollback", env_for("rollback"), aws)
        self.assertIn("revision 2", result)  # 3 is a bootstrap build, 99 belongs to another family
        self.assertEqual(aws.current, aws.arn(2))
        self.assertEqual(aws.registered, [])

    def test_skips_a_revision_with_the_running_images(self):
        history = released_history()
        history[3] = task_def(3, tag=SHA)  # a re-run deploy registered the same images again
        aws = FakeAws(revisions=history, current=4, desired=1)
        result, _ = run("rollback", env_for("rollback"), aws)
        self.assertIn("revision 2", result)

    def test_after_a_failed_deploy_returns_to_the_tasks_still_serving(self):
        aws = FakeAws(revisions=released_history(), current=4, desired=1)
        aws.override_deployments = [
            {"status": "PRIMARY", "taskDefinition": aws.arn(4), "rolloutState": "FAILED", "runningCount": 0},
            {"status": "ACTIVE", "taskDefinition": aws.arn(2), "runningCount": 1},
        ]
        result, _ = run("rollback", env_for("rollback"), aws)
        self.assertIn("revision 2", result)

    def test_after_a_failed_deploy_without_running_tasks_asks_for_a_revision(self):
        aws = FakeAws(revisions=released_history(), current=4, desired=1)
        aws.override_deployments = [
            {"status": "PRIMARY", "taskDefinition": aws.arn(4), "rolloutState": "FAILED", "runningCount": 0}]
        with self.assertRaisesRegex(d.Stop, "give the revision number"):
            run("rollback", env_for("rollback"), aws)

    def test_explicit_revision(self):
        aws = FakeAws(revisions=released_history(), current=2, desired=1)
        result, _ = run("rollback", env_for("rollback", ROLLBACK_REVISION="4"), aws)
        self.assertIn("revision 4", result)

    def test_explicit_revision_must_differ_from_the_running_one(self):
        aws = FakeAws(revisions=released_history(), current=4, desired=1)
        with self.assertRaisesRegex(d.Stop, "already running"):
            run("rollback", env_for("rollback", ROLLBACK_REVISION="4"), aws)

    def test_explicit_bootstrap_revision_is_refused(self):
        aws = FakeAws(revisions=released_history(), current=4, desired=1)
        with self.assertRaisesRegex(d.Stop, "not a released build"):
            run("rollback", env_for("rollback", ROLLBACK_REVISION="3"), aws)
        self.assertNotIn(("ecs", "update-service"), aws.ops())

    def test_revision_with_another_environments_role_is_skipped(self):
        history = released_history()
        history[2]["taskRoleArn"] = f"arn:aws:iam::{ACCOUNT}:role/{PREFIX}-prd-task"
        aws = FakeAws(revisions=history, current=4, desired=1)
        with self.assertRaisesRegex(d.Stop, "No earlier released revision"):
            run("rollback", env_for("rollback"), aws)

    def test_rollback_starts_a_task_when_stopped(self):
        aws = FakeAws(revisions=released_history(), current=4, desired=0)
        run("rollback", env_for("rollback"), aws)
        self.assertEqual(aws.desired, 1)


class PostgrestRollbackTest(unittest.TestCase):
    """Adding or removing postgrest switches databases. Only a named revision may do it, on a stopped service."""

    def test_automatic_rollback_does_not_switch(self):
        histories = {
            "just turned on": {1: task_def(1, tag=OLD_SHA), 2: with_postgrest(task_def(2, tag=SHA))},
            "just turned off": {1: with_postgrest(task_def(1, tag=OLD_SHA)), 2: task_def(2, tag=SHA)},
        }
        for name, history in histories.items():
            with self.subTest(name):
                aws = FakeAws(revisions=history, current=2, desired=1)
                with self.assertRaisesRegex(d.Stop, "same containers; give the revision number"):
                    run("rollback", env_for("rollback"), aws)
                self.assertNotIn(("ecs", "update-service"), aws.ops())

    def test_automatic_rollback_skips_revisions_across_the_switch(self):
        aws = FakeAws(revisions={1: with_postgrest(task_def(1, tag=OLD_SHA)), 2: task_def(2, tag=OLD_SHA),
                                 3: with_postgrest(task_def(3, tag=SHA))}, current=3, desired=1)
        result, _ = run("rollback", env_for("rollback"), aws)
        self.assertIn("revision 1", result)

    def test_a_different_postgrest_image_is_an_earlier_version(self):
        aws = FakeAws(revisions={1: with_postgrest(task_def(1, tag=SHA), tag="d" * 40),
                                 2: with_postgrest(task_def(2, tag=SHA))}, current=2, desired=1)
        result, _ = run("rollback", env_for("rollback"), aws)
        self.assertIn("revision 1", result)

    def test_a_named_revision_switches_either_way_only_on_a_stopped_service(self):
        for current, target, message in ((2, 1, "container: absent"), (1, 2, "container: present")):
            for desired in (0, 1):
                with self.subTest(message, desired=desired):
                    aws = FakeAws(revisions={1: task_def(1, tag=OLD_SHA), 2: with_postgrest(task_def(2, tag=SHA))},
                                  current=current, desired=desired)
                    env = env_for("rollback", ROLLBACK_REVISION=str(target))
                    if desired:
                        with self.assertRaisesRegex(d.Stop, "Stop the service"):
                            run("rollback", env, aws)
                        self.assertNotIn(("ecs", "update-service"), aws.ops())
                        continue
                    result, out = run("rollback", env, aws)
                    self.assertIn(f"revision {target}", result)
                    self.assertIn(message, out)
                    self.assertEqual(aws.registered, [])

    def assert_return_refused(self, rollout, old_running):
        aws = FakeAws(revisions={1: task_def(1, tag=OLD_SHA), 2: with_postgrest(task_def(2, tag=SHA))},
                      current=2, desired=1)
        aws.override_deployments = [
            {"status": "PRIMARY", "taskDefinition": aws.arn(2), "rolloutState": rollout,
             "desiredCount": 1, "runningCount": 0},
            {"status": "ACTIVE", "taskDefinition": aws.arn(1), "desiredCount": 1, "runningCount": old_running},
        ]
        with self.assertRaisesRegex(d.Stop, "Stop the service"):
            run("rollback", env_for("rollback", ROLLBACK_REVISION="1"), aws)
        self.assertNotIn(("ecs", "update-service"), aws.ops())

    def test_returning_across_the_switch_is_refused_while_the_rollout_is_in_progress(self):
        self.assert_return_refused("IN_PROGRESS", old_running=1)

    def test_returning_across_the_switch_is_refused_when_no_old_task_is_left(self):
        self.assert_return_refused("FAILED", old_running=0)

    def test_a_failed_switch_returns_to_the_tasks_still_serving(self):
        plain, rest = task_def(1, tag=OLD_SHA), with_postgrest(task_def(1, tag=OLD_SHA))
        for name, serving, failed in (("on", plain, with_postgrest(task_def(2, tag=SHA))), ("off", rest, task_def(2, tag=SHA))):
            for revision in ("", "1"):
                with self.subTest(name, revision=revision):
                    aws = FakeAws(revisions={1: serving, 2: failed}, current=2, desired=1)
                    aws.override_deployments = [
                        {"status": "PRIMARY", "taskDefinition": aws.arn(2), "rolloutState": "FAILED",
                         "desiredCount": 1, "runningCount": 0},
                        {"status": "ACTIVE", "taskDefinition": aws.arn(1), "desiredCount": 1, "runningCount": 1},
                    ]
                    result, _ = run("rollback", env_for("rollback", ROLLBACK_REVISION=revision), aws)
                    self.assertIn("revision 1", result)


class ScaleTest(unittest.TestCase):
    def test_scale_to_zero_changes_only_the_count(self):
        aws = FakeAws(revisions=released_history(), current=4, desired=1)
        result, _ = run("scale", env_for("scale"), aws)
        self.assertIn("SCALED stg to 0", result)
        update = [c for c in aws.calls if c[:2] == ("ecs", "update-service")][0]
        self.assertNotIn("--task-definition", update)
        self.assertEqual(aws.current, aws.arn(4))

    def test_scale_to_zero_after_a_failed_deploy(self):
        aws = FakeAws(revisions=released_history(), current=4, desired=1)
        aws.override_deployments = [
            {"status": "PRIMARY", "taskDefinition": aws.arn(4), "rolloutState": "FAILED", "runningCount": 0}]
        result, _ = run("scale", env_for("scale"), aws)
        self.assertIn("SCALED stg to 0", result)

    def test_scale_up_needs_a_released_build(self):
        aws = FakeAws(current=1, desired=0)
        with self.assertRaisesRegex(d.Stop, "deploy first"):
            run("scale", env_for("scale", DESIRED_COUNT="1"), aws)

    def test_scale_up_waits_for_the_task(self):
        aws = FakeAws(revisions=released_history(), current=4, desired=0)
        result, _ = run("scale", env_for("scale", DESIRED_COUNT="1"), aws)
        self.assertIn("SCALED stg to 1", result)
        self.assertEqual(aws.desired, 1)


class MainTest(unittest.TestCase):
    def test_failure_is_scrubbed_and_summarised(self):
        aws = FakeAws()
        aws.fail_rollout = True
        with tempfile.TemporaryDirectory() as folder:
            summary = os.path.join(folder, "summary.md")
            env = env_for(GITHUB_STEP_SUMMARY=summary)
            with redirect_stdout(io.StringIO()) as out:
                code = d.main(["deploy"], env, aws, github=head_at(SHA))
            with open(summary, encoding="utf-8") as stream:
                written = stream.read()
        self.assertEqual(code, 1)
        self.assertIn("ECS_STOPPED", out.getvalue())
        self.assertNotIn(ACCOUNT, out.getvalue() + written)
        self.assertIn("<account>", written)

    def test_unexpected_errors_fail_closed(self):
        def broken(*args):
            raise KeyError("boom")
        with redirect_stdout(io.StringIO()) as out:
            code = d.main(["deploy"], env_for(), broken, github=head_at(SHA))
        self.assertEqual(code, 1)
        self.assertIn("unexpected KeyError", out.getvalue())

    def test_requires_exactly_one_command(self):
        with redirect_stdout(io.StringIO()):
            self.assertEqual(d.main([], env_for(), FakeAws()), 1)


if __name__ == "__main__":
    unittest.main()
