// `demoman setup --ci`: the GitHub Actions workflow that records the repo's
// flows again after each successful deployment, each published release, once
// a day, or on each merge to main, read-only, and hands what changed to a
// job of its own that runs `demoman deliver` and none of the app's code.

import { join } from "node:path";
import { parseArgs } from "node:util";
import { APP_FILE, type AppSpec, parseApp } from "@demoman/run-core";
import {
  type AppProposal,
  BYPASS_ENV as BYPASS_SECRET,
  type GitRunner,
} from "@demoman/runner/package";
import { SETUP_BRANCH } from "./ci-pr.js";
import { envFileNames, type SecretValues } from "./ci-secrets.js";
import {
  applyCiSetup,
  type CiChoices,
  type CiDeps,
  type CiPlan,
  type CiStop,
  checkQuestion,
  planCiSetup,
  planLines,
  redact,
  type TriggerOffer,
  triggerNote,
  triggerOffers,
} from "./ci-setup.js";
import type { Watched } from "./ci-watch.js";
import { COMMIT_SUBJECT } from "./deliver.js";
import { PACKAGE_NAME } from "./names.js";

/** setup-bun by commit, not tag: it runs in the refresh job, beside the
 *  app's secrets and the artifact deliver commits from, and a tag can be
 *  moved to other code. The tag rides in the workflow's comment. `gh api
 *  repos/oven-sh/setup-bun/git/ref/tags/<tag>` gives a newer one's sha. */
export const SETUP_BUN = "0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0";
/** setup-node by commit too, for the same reason: it runs in the refresh
 *  job and in the deliver job, which can push. `gh api
 *  repos/actions/setup-node/git/ref/tags/<tag>` gives a newer one's sha. */
export const SETUP_NODE = "49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0";

export interface CiOptions {
  version: string;
  trigger: "push" | "release" | "daily" | "manual" | { deployment: string };
  route: "pr" | "main";
  /** The branch a push trigger watches; `main` when not given. */
  branch?: string;
  /** Write the files flows to demoman-out and upload it as an artifact. */
  artifact?: boolean;
  /** How the app starts (.demoman/app.json); null when the repo has none. */
  app: AppSpec | null;
  /** Secret names the workflow passes through: bare account names (each
   *  gives DEMOMAN_SECRET_N and its _ORIGIN) and the app's full env names. */
  secrets: { accounts: string[]; app: string[] };
}

export const CI_WORKFLOW_PATH = ".github/workflows/demoman.yml";

/** A GitHub expression, written without a template-looking literal. */
export const expr = (e: string): string => `\${{ ${e} }}`;

/** The loop guard's script: it reads the triggering commit's message from
 *  $SHA. The refresh pull request's merge commit reads "Merge pull request
 *  #N from <owner>/demoman/refresh"; its squash merge, "Refresh demo videos
 *  (#N)" with or without the PR's description; both routes' commits carry
 *  the marker. */
export const GUARD_SCRIPT = `msg=$(git log -1 --format=%B "$SHA")
if printf '%s' "$msg" | grep -qE '\\[skip demoman\\]|/demoman/refresh|^${COMMIT_SUBJECT} \\(#[0-9]+\\)$'; then
  echo "skip=true" >> "$GITHUB_OUTPUT"
  echo "Skipping: this commit is Demoman's own refresh, and refreshing on it would loop."
fi`;

/** A deployment or release names a commit on any branch, or a fork's:
 *  refreshing it would run its app.json with this repo's secrets and open its
 *  branch into the default one. Exit 1 is "not an ancestor"; any
 *  other failure is git's and stops the job. */
export const ON_DEFAULT_SCRIPT = `git merge-base --is-ancestor "$SHA" "origin/$DEFAULT_BRANCH" && code=0 || code=$?
if [ "$code" -eq 1 ]; then
  echo "skip=true" >> "$GITHUB_OUTPUT"
  echo "::notice::Skipping: $SHA is not on $DEFAULT_BRANCH. Demoman refreshes only commits the default branch holds, so another branch's or a fork's deployment opens no refresh pull request."
  exit 0
elif [ "$code" -ne 0 ]; then
  echo "::error::Could not tell whether $SHA is on $DEFAULT_BRANCH (git merge-base exited $code), so nothing was refreshed."
  exit "$code"
fi`;

/** The hand-off step's script: refresh writes demoman-handoff/handoff.json
 *  on every path that would deliver, so a green refresh without one is a
 *  defect, and a red one has said why it stopped. */
export const HANDOFF_SCRIPT = `if [ -f demoman-handoff/handoff.json ]; then
  echo "present=true" >> "$GITHUB_OUTPUT"
elif [ "$REFRESH_OUTCOME" = success ]; then
  echo "::error::refresh exited 0 but wrote no hand-off, so nothing can be delivered"
  exit 1
else
  echo "::notice::The job stopped before handing off (the refresh step's outcome: $REFRESH_OUTCOME), so nothing is delivered."
fi`;

export const RELEASE_MAIN =
  "--route main cannot go with a release trigger: the released commit is a tag, not a branch, so the refresh cannot commit on main from it. Use --route pr there, or a daily, push or manual trigger.";

export const FORK_REFUSAL =
  "Secrets are not given to pull requests from forks, so this check cannot sign in or start the app; a maintainer can run it from a branch in this repository.";

const SECRET_NAME = /^[A-Z_][A-Z0-9_]*$/;
/** An environment name the workflow's condition can quote. */
export const ENVIRONMENT_NAME = /^[\w .-]+$/;

/** Every env name the workflow passes through: each account's value and the
 *  one origin it may be typed on, then the app's own. */
function secretNames(o: CiOptions): string[] {
  return [
    ...o.secrets.accounts.flatMap((n) => [
      `DEMOMAN_SECRET_${n}`,
      `DEMOMAN_SECRET_${n}_ORIGIN`,
    ]),
    ...o.secrets.app,
  ];
}

/** Whether the workflow runs by hand (`workflow_dispatch`): a
 *  release or deployment trigger records that release or deployment, which
 *  a manual run lacks. Manual runs only by hand. */
export const runsByHand = (trigger: CiOptions["trigger"]): boolean =>
  trigger === "push" || trigger === "daily" || trigger === "manual";

function shapeOf(o: CiOptions) {
  const deployment =
    typeof o.trigger === "string" ? null : o.trigger.deployment;
  const kind = typeof o.trigger === "string" ? o.trigger : "deployment";
  return {
    deployment,
    kind,
    // Only a push can be Demoman's own commit; the other triggers have no loop.
    guarded: kind === "push" || kind === "deployment",
    // A deployed sha or released tag may be on any branch.
    onDefault: kind === "deployment" || kind === "release",
    branch: o.branch ?? "main",
  } as const;
}

/** The app's services as a job's `services:` block; every value is a quoted
 *  scalar, so nothing in app.json can add a key or an expression. */
function servicesBlock(app: AppSpec | null): string {
  const entries = Object.entries(app?.services ?? {});
  if (entries.length === 0) return "";
  const q = (v: string): string => {
    if (v.includes("${{")) {
      throw new Error(
        `.demoman/app.json has "\${{" in a service value; a workflow would evaluate it, so write the service by hand`,
      );
    }
    return JSON.stringify(v);
  };
  const out = entries.map(([name, svc]) => {
    const env = Object.entries(svc.env);
    return [
      `      ${q(name)}:`,
      `        image: ${q(svc.image)}`,
      ...(svc.ports.length > 0
        ? ["        ports:", ...svc.ports.map((p) => `          - ${q(p)}`)]
        : []),
      ...(env.length > 0
        ? ["        env:", ...env.map(([k, v]) => `          ${q(k)}: ${q(v)}`)]
        : []),
      ...(svc.options === null ? [] : [`        options: ${q(svc.options)}`]),
    ].join("\n");
  });
  return `    services:\n${out.join("\n")}\n`;
}

/** The commit a job checks out: the deployed sha or the released tag. */
function checkoutRef(kind: string): string {
  return kind === "deployment"
    ? `\n          ref: ${expr("github.event.deployment.sha")}`
    : kind === "release"
      ? `\n          ref: ${expr("github.event.release.tag_name")}`
      : "";
}

/** The job that delivers the refresh job's hand-off. It can push and open
 *  pull requests, so it runs nothing of the app's and restores no cache:
 *  the refresh job could have written one. */
function deliverJob(o: CiOptions): string {
  const { kind, onDefault } = shapeOf(o);
  return `    needs: refresh
    if: ${expr("!cancelled() && needs.refresh.outputs.handoff == 'true'")}
    runs-on: ubuntu-24.04
    permissions:
      contents: write
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          # git add turns a video into an LFS pointer only with LFS set up.
          lfs: true
          # deliver pushes with GH_TOKEN; none is left in .git/config.
          persist-credentials: false${checkoutRef(kind)}
      # Plain, at v4: this job restores no cache (the refresh job could have
      # written it), and setup-node v5 restores npm's on its own.
      - uses: actions/setup-node@${SETUP_NODE}
        with:
          node-version: 22
      - uses: actions/download-artifact@v4
        with:
          name: demoman-handoff
          path: demoman-handoff
      - name: Deliver what the refresh changed
        run: npx --prefix ~/ -y ${PACKAGE_NAME}@${o.version} deliver ${o.route} demoman-handoff
        env:
          GH_TOKEN: ${expr("github.token")}${onDefault ? `\n          DEMOMAN_DEFAULT_BRANCH: ${expr("github.event.repository.default_branch")}` : ""}
`;
}

export function ciWorkflow(o: CiOptions): string {
  const { deployment, kind } = shapeOf(o);
  for (const n of secretNames(o)) {
    if (!SECRET_NAME.test(n) || n.startsWith("GITHUB_") || n === "GH_TOKEN") {
      throw new Error(
        `the secret name "${n}" is not A-Z, 0-9 and _, starts with GITHUB_, or is GH_TOKEN (the workflow's own); a workflow cannot pass it through`,
      );
    }
  }
  // The name goes inside a single-quoted expression string.
  if (deployment !== null && !ENVIRONMENT_NAME.test(deployment)) {
    throw new Error(
      `the deployment environment "${deployment}" has characters other than letters, digits, spaces, "_", "." and "-"; write the workflow's condition by hand`,
    );
  }
  const { branch } = shapeOf(o);
  if (!/^[\w./-]+$/.test(branch)) {
    throw new Error(
      `the branch "${branch}" has characters a workflow cannot take here`,
    );
  }
  if (deployment !== null && o.route === "main") {
    throw new Error(DEPLOYMENT_MAIN);
  }
  if (kind === "release" && o.route === "main") throw new Error(RELEASE_MAIN);
  const on = [
    {
      push: `  push:\n    branches: [${branch}]`,
      release: "  release:\n    types: [published]",
      daily: '  schedule:\n    - cron: "17 6 * * *"',
      deployment: "  deployment_status:",
      manual: null,
    }[kind],
    runsByHand(o.trigger) ? "  workflow_dispatch:" : null,
  ]
    .filter((l) => l !== null)
    .join("\n");
  // A manual run off the watched branch is refused by the job's first
  // step (offBranchStep), so the run fails and says why, never skipped.
  const guard =
    kind === "push"
      ? `!contains(github.event.head_commit.message, '[skip demoman]') && github.actor != 'github-actions[bot]'`
      : kind === "deployment"
        ? `github.event.deployment_status.state == 'success' && github.event.deployment.environment == '${deployment}'`
        : null;
  const refreshIf = expr(
    `github.event_name != 'pull_request'${guard === null ? "" : ` && (${guard})`}`,
  );
  // The group is taken before any job's `if`: a run the refresh job would
  // skip (a preview's deployment status, Demoman's own push), or one by hand
  // off the branch that offBranchStep refuses, gets a group of its own, or it
  // could replace a pending run that would refresh.
  const refreshes = [
    guard === null ? null : `(${guard})`,
    runsByHand(o.trigger)
      ? `(github.event_name != 'workflow_dispatch' || github.ref_name == '${branch}')`
      : null,
  ].filter((c) => c !== null);
  const group = expr(
    `github.event_name == 'pull_request' && format('demoman-check-{0}', github.ref) || ${refreshes.length === 0 ? "'demoman-refresh'" : `${refreshes.join(" && ")} && 'demoman-refresh' || format('demoman-idle-{0}', github.run_id)`}`,
  );
  // A deployment trigger records the deployed app (--base-url): nothing to serve.
  const services = deployment === null ? servicesBlock(o.app) : "";
  return `name: Demoman
on:
${on}
  pull_request:
    paths: [".github/workflows/demoman.yml", ".demoman/**"]
# One group for the whole run: a newer refresh never lands between an older
# run's refresh and its deliver. The check runs one per ref, the newest.
concurrency:
  group: ${group}
  cancel-in-progress: ${expr("github.event_name == 'pull_request'")}
jobs:
  refresh:
    if: ${refreshIf}
    runs-on: ubuntu-24.04
    permissions:
      contents: read${o.artifact === true || kind === "daily" ? "\n      actions: read" : ""}
    outputs:
      handoff: ${expr("steps.ready.outputs.ready")}
${services}    steps:
${refreshSteps(o, {
  deliver: true,
  outDir: `${o.artifact === true ? " --out-dir demoman-out --previous demoman-out" : ""} --failures demoman-failed`,
})}  deliver:
${deliverJob(o)}  check:
    if: ${expr("github.event_name == 'pull_request'")}
    runs-on: ubuntu-24.04
    permissions:
      contents: read${deployment === null ? "" : "\n      deployments: read"}
${services}    steps:
${refreshSteps(o, { deliver: false, outDir: " --out-dir demoman-check --failures demoman-check/failed" })}      - name: Gather the files a commit flow would write
        if: always()
        run: |
          [ -f demoman-check/demoman-refresh.json ] || exit 0
          mkdir -p demoman-check/repo
          jq -r '.videos[] | select(.deliver == "commit") | .files[].path' demoman-check/demoman-refresh.json | xargs -r -I{} cp --parents {} demoman-check/repo/
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: demoman-check
          path: demoman-check
`;
}

/** What an update keeps from the workflow already on the default branch:
 *  read back from the text ciWorkflow writes, or why it cannot be.
 *  A hand-edited workflow that still reads as one of ours is taken at its
 *  word; the setup pull request's diff shows the person what changes. */
export type FoundWorkflow =
  | {
      trigger: CiOptions["trigger"];
      route: "pr" | "main";
      artifact: boolean;
      /** The release that wrote it, from its `npx demoman@<version>` line. */
      release: string | null;
    }
  | { unreadable: string };

export function foundWorkflow(text: string): FoundWorkflow {
  // `refresh --deliver pr` before the deliver job, `demoman@x deliver pr` since.
  const route = /\bdeliver (pr|main)\b/.exec(text)?.[1] as
    | "pr"
    | "main"
    | undefined;
  if (route === undefined)
    return { unreadable: "it has no refresh step that delivers by pr or main" };
  const on = /^on:\n((?: {2}.*\n?)*)/m.exec(text)?.[1] ?? "";
  const has = (key: string) => new RegExp(`^ {2}${key}:`, "m").test(on);
  let trigger: CiOptions["trigger"];
  if (has("deployment_status")) {
    const env = /github\.event\.deployment\.environment == '([^']*)'/.exec(
      text,
    )?.[1];
    if (env === undefined)
      return {
        unreadable: "it runs on deployment_status but names no environment",
      };
    trigger = { deployment: env };
  } else if (has("release")) trigger = "release";
  else if (has("schedule")) trigger = "daily";
  else if (has("push")) trigger = "push";
  else if (has("workflow_dispatch")) trigger = "manual";
  else return { unreadable: "it runs on none of Demoman's triggers" };
  return {
    trigger,
    route,
    artifact: /--out-dir demoman-out\b/.test(text),
    release: /-y \S*?\bdemoman@(\S+)/.exec(text)?.[1] ?? null,
  };
}

/** Whether release `a` is older than `b` (x.y.z, a pre-release before its
 *  release); null when either is not one (`latest`, `next`). Never a plain
 *  string difference, which would offer a newer workflow a downgrade. */
export function releaseOlder(a: string, b: string): boolean | null {
  const parse = (v: string) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(v);
    return m === null
      ? null
      : { n: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? null };
  };
  const x = parse(a);
  const y = parse(b);
  if (x === null || y === null) return null;
  for (let i = 0; i < 3; i++) {
    const d = (x.n[i] ?? 0) - (y.n[i] ?? 0);
    if (d !== 0) return d < 0;
  }
  if (x.pre === y.pre) return false;
  if (x.pre === null) return false;
  if (y.pre === null) return true;
  // Per semver: dot-separated parts, numbers as numbers (rc.9 < rc.10).
  const xs = x.pre.slice(1).split(".");
  const ys = y.pre.slice(1).split(".");
  for (let i = 0; i < Math.max(xs.length, ys.length); i++) {
    const p = xs[i];
    const q = ys[i];
    if (p === undefined) return true;
    if (q === undefined) return false;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q);
    if (pn !== qn) return pn;
    return p < q;
  }
  return false;
}

/** The release the repo's CI workflow records with, against `running`
 *  (this demoman's): `older` when CI records with an older Demoman than this
 *  one; `file: null` when the repo has none. Read from the default branch
 *  as last fetched (`ref`, from origin/HEAD): the copy CI runs, and the one
 *  setup --ci and the Studio judge, not the checkout's. */
export type WorkflowPin =
  | { file: null }
  | { file: string; ref: string; release: string; older: boolean | null }
  | { file: string; unreadable: string };

export async function workflowPin(
  root: string,
  running: string,
  git: GitRunner,
): Promise<WorkflowPin> {
  const file = CI_WORKFLOW_PATH;
  const said = (r: { stderr: string; code: number }) =>
    r.stderr.trim() || `exit ${r.code}`;
  const remotes = await git(["remote"], root);
  if (remotes.code !== 0)
    return { file, unreadable: `git remote failed: ${said(remotes)}` };
  // No origin, no GitHub workflow that runs.
  if (!remotes.stdout.split("\n").includes("origin")) return { file: null };
  const head = await git(["rev-parse", "--abbrev-ref", "origin/HEAD"], root);
  if (head.code !== 0)
    return {
      file,
      unreadable: `the default branch is not known here (origin/HEAD: ${said(head)}); git remote set-head origin --auto names it`,
    };
  const ref = head.stdout.trim();
  const shown = await git(["show", `${ref}:${file}`], root);
  if (shown.code !== 0)
    return /does not exist|exists on disk, but not in/.test(shown.stderr)
      ? { file: null }
      : { file, unreadable: `git show ${ref}:${file} failed: ${said(shown)}` };
  const found = foundWorkflow(shown.stdout);
  if ("unreadable" in found) return { file, unreadable: found.unreadable };
  if (found.release === null)
    return { file, unreadable: "it names no Demoman release" };
  return {
    file,
    ref,
    release: found.release,
    older: releaseOlder(found.release, running),
  };
}

/** What `refresh` and `status` say when CI records with an older release;
 *  null when it does not, or cannot be told. */
export const olderPinLine = (
  pin: WorkflowPin,
  running: string,
): string | null =>
  "older" in pin && pin.older === true
    ? `${pin.file} on ${pin.ref} (as last fetched) records with demoman@${pin.release}, older than this demoman ${running}, and CI keeps that release until the workflow is updated: run npx demoman setup --ci, or Update CI in the Studio`
    : null;

/** The steps both jobs share. `deliver` is the refresh job, whose hand-off
 *  the deliver job delivers; without it these are the self-check's steps,
 *  which run on the setup pull request and deliver nothing. */
function refreshSteps(
  o: CiOptions,
  { deliver, outDir }: { deliver: boolean; outDir: string },
): string {
  const shape = shapeOf(o);
  // The check is none of the triggers: no loop guard, no deployed commit,
  // no skip; under a deployment trigger it still records the deployed app.
  const kind: string = deliver ? shape.kind : "check";
  const deployment = deliver ? shape.deployment : null;
  const environment = shape.deployment;
  const loopGuard = deliver && shape.guarded;
  const onDefault = deliver && shape.onDefault;
  const guarded = loopGuard || onDefault;
  const branch = shape.branch;
  const npx = `npx --prefix ~/ -y ${PACKAGE_NAME}@${o.version}`;
  const sha = expr(
    deployment === null ? "github.sha" : "github.event.deployment.sha",
  );
  const ref = checkoutRef(kind);
  // Whether a later step runs: null when nothing before it can skip the job.
  // The daily run's check (`refresh --check`) skips what follows it when
  // every flow was recorded at this commit.
  const skipCond = guarded
    ? "steps.guard.outputs.skip != 'true'"
    : kind === "daily"
      ? "steps.fresh.outputs.skip != 'true'"
      : null;
  const ifRun = skipCond === null ? "" : `\n        if: ${expr(skipCond)}`;
  // Steps before the daily check run whatever it answers.
  const ifEarly = kind === "daily" ? "" : ifRun;
  // The URL is set by whoever may post deployment statuses: it reaches the
  // shell through env, never interpolated into the run line. A deployment
  // that names none stops the step with that said, not a usage error.
  // The check runs on a pull request, so it reads the URL of the
  // environment's newest successful deployment itself (deployedStep).
  const baseUrl =
    environment === null
      ? ""
      : ` --base-url "\${DEMOMAN_BASE_URL:?the deployment named no environment_url, so there is no deployed app to record}"`;
  // Vercel's bypass secret, for a protected preview: empty when the repo
  // sets none, and then not sent. Only refresh is given it, never deliver.
  const baseUrlEnv =
    environment === null
      ? ""
      : `\n          DEMOMAN_BASE_URL: ${expr(deliver ? "github.event.deployment_status.environment_url" : "steps.deployed.outputs.url")}\n          ${BYPASS_SECRET}: ${expr(`secrets.${BYPASS_SECRET}`)}`;
  const deployedStep =
    deliver || environment === null
      ? ""
      : `      - name: Find the deployed app
        id: deployed
        env:
          GH_TOKEN: ${expr("github.token")}
          ENVIRONMENT: "${environment}"
        run: |
${DEPLOYED_SCRIPT.split("\n")
  .map((l) => `          ${l}`)
  .join("\n")}
`;
  // The artifact is cumulative: the last one is downloaded into demoman-out
  // and refresh compares against it in place, so an unchanged flow's receipt
  // and video stay for the next run. A missing folder is refresh's "nothing
  // to compare against", said in its note.
  // This workflow's own runs on its own trigger, in this repository: a
  // fork's pull request or another workflow can upload an artifact of the
  // same name, which must never stand in for what was delivered.
  const fetch =
    deliver && o.artifact === true
      ? `      - name: Fetch the last run's videos${ifEarly}
        env:
          GH_TOKEN: ${expr("github.token")}
          EVENT: ${{ push: "push", release: "release", daily: "schedule", deployment: "deployment_status", manual: "workflow_dispatch" }[kind]}
          BRANCH: "${kind === "push" || kind === "daily" || kind === "manual" ? branch : ""}"
          ENVIRONMENT: "${deployment ?? ""}"
        run: |
          wf=\${GITHUB_WORKFLOW_REF%%@*}
          export WF=\${wf#"$GITHUB_REPOSITORY"/}
          # Only this workflow's own runs on its own event or run by hand (and
          # branch), from this repository, newest first: never a fork's or
          # another workflow's artifact.
          id=""
          at=""
          said=""
          if ! runs=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/\${WF##*/}/runs?status=completed&per_page=100\${BRANCH:+&branch=$BRANCH}" --jq '[.workflow_runs[] | select(((.path // "") | startswith($ENV.WF)) and (.event == $ENV.EVENT or .event == "workflow_dispatch") and (($ENV.BRANCH // "") == "" or .head_branch == $ENV.BRANCH) and .head_repository.id == .repository.id)] | sort_by(.created_at) | reverse | .[] | "\\(.id) \\(.head_sha)"'); then
            said="::warning::This workflow's earlier runs could not be listed"
          else
            while read -r r sha <&3; do
              [ -n "$r" ] || continue
              if [ -n "$ENVIRONMENT" ]; then
                # A fork's preview deployment runs this workflow too: only a
                # commit deployed to this environment counts.
                if ! d=$(gh api -X GET "repos/$GITHUB_REPOSITORY/deployments" -f sha="$sha" -f environment="$ENVIRONMENT" --jq length); then
                  said="::warning::The deployments of run $r's commit could not be listed"
                  break
                fi
                [ "$d" -gt 0 ] || continue
              else
                # A tag named like the branch matches it too: the commit must be on it.
                git merge-base --is-ancestor "$sha" HEAD 2>/dev/null || continue
              fi
              if ! n=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$r/artifacts?name=demoman-videos" --jq '[.artifacts[] | select(.name == "demoman-videos" and .expired == false)] | length'); then
                said="::warning::Run $r's artifacts could not be listed"
                break
              fi
              if [ "$n" -gt 0 ]; then
                id=$r
                at=$sha
                break
              fi
            done 3<<< "$runs"
          fi
          if [ -n "$said" ]; then
            echo "$said, so every files flow is compared with nothing."
          elif [ -z "$id" ]; then
            echo "None of this workflow's newest 100 runs here has a demoman-videos artifact, so every files flow is compared with nothing."
          elif ! gh run download "$id" --repo "$GITHUB_REPOSITORY" --name demoman-videos --dir demoman-out; then
            rm -rf demoman-out
            echo "::warning::Run $id's demoman-videos artifact could not be downloaded, so every files flow is compared with nothing."
          else
            # Said, so a changed flow's baseline can be traced to its run.
            echo "Each files flow is compared with run $id's demoman-videos artifact, recorded at $at: $GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$id"
          fi
`
      : "";
  // Exit 3 is refresh --check's "nothing new"; any other failure stops the job.
  // A manual run always refreshes: "nothing new" answers the schedule.
  const freshStep = `      - name: Anything new since the last refresh?
        id: fresh
        if: ${expr("github.event_name != 'workflow_dispatch'")}
        env:
          GH_TOKEN: ${expr("github.token")}
        run: |
          wf=\${GITHUB_WORKFLOW_REF%%@*}
          export WF=\${wf#"$GITHUB_REPOSITORY"/}
          # The commit this workflow's last successful scheduled or manual run
          # refreshed at: it recorded or confirmed every flow there.
          since=""
          if s=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/\${WF##*/}/runs?status=success&per_page=100" --jq '[.workflow_runs[] | select(((.path // "") | startswith($ENV.WF)) and (.event == "schedule" or .event == "workflow_dispatch") and .head_repository.id == .repository.id)] | .[0].head_sha // ""'); then
            if [ -n "$s" ] && git merge-base --is-ancestor "$s" HEAD 2>/dev/null; then
              since="--since $s"
            fi
          else
            echo "::warning::This workflow's earlier runs could not be listed, so each flow is judged by its receipt."
          fi
          # $since is unquoted on purpose: empty, or two words.
          if ${npx} refresh --check${o.artifact === true ? " --previous demoman-out" : ""} $since; then
            echo "skip=false" >> "$GITHUB_OUTPUT"
          else
            code=$?
            [ "$code" -eq 3 ] || exit "$code"
            echo "skip=true" >> "$GITHUB_OUTPUT"
            echo "Nothing but the refresh's own files changed since each repo flow was last recorded or refreshed; nothing to refresh."
          fi
`;
  // Refresh starts the app from app.json, unless it records a deployment:
  // ubuntu has npm only, so pnpm and yarn come through corepack, bun by its action.
  const started = environment === null ? o.app : null;
  const tools =
    started === null
      ? ""
      : `      - name: Turn on pnpm and yarn${ifRun}
        run: corepack enable
${/\bbunx?\b/.test([...started.install, started.start].join("\n")) ? `      - uses: oven-sh/setup-bun@${SETUP_BUN}${ifRun}\n` : ""}`;
  const script = [
    ...(onDefault ? [ON_DEFAULT_SCRIPT] : []),
    ...(loopGuard ? [GUARD_SCRIPT] : []),
  ]
    .join("\n")
    .split("\n")
    .map((l) => `          ${l}`)
    .join("\n");
  const secretEnv = secretNames(o)
    .map((n) => `\n          ${n}: ${expr(`secrets.${n}`)}`)
    .join("");
  // The refresh job's refresh gets no token: it makes no GitHub call, and
  // the app it starts inherits its environment. The check keeps its own.
  const refreshEnv = `${deliver ? "" : `\n          GH_TOKEN: ${expr("github.token")}`}${baseUrlEnv}${secretEnv}`;
  const forkStep =
    secretNames(o).length === 0
      ? ""
      : `      - name: Secrets on a fork's pull request
        if: ${expr("github.event.pull_request.head.repo.full_name != github.repository")}
        run: |
          echo "::error::${FORK_REFUSAL}"
          exit 1
`;
  // A manual run picks its branch: record only the branch this watches,
  // never a feature branch delivered, and say so rather than skip.
  // The branch is checked against [\w./-]+, so it is safe in the echo.
  const offBranchStep =
    deliver && runsByHand(o.trigger)
      ? `      - name: A run by hand records ${branch} only
        if: ${expr(`github.event_name == 'workflow_dispatch' && github.ref_name != '${branch}'`)}
        run: |
          echo "::error::This workflow records ${branch} only, and this run was started on $GITHUB_REF_NAME, so nothing was recorded. Run it again from ${branch}: Actions → Demoman → Run workflow, Use workflow from ${branch}."
          exit 1
`
      : "";
  // First: a fork's pull request, or a manual run on the wrong branch,
  // fails in seconds, before any install.
  return `${deliver ? offBranchStep : forkStep}      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          # A committed video in LFS is compared, not replaced as a pointer.
          lfs: true
          # The app's install, start and reset run in this checkout: no token
          # left in .git/config for them to read.
          persist-credentials: false${ref}
${
  guarded
    ? `      - name: ${loopGuard ? (onDefault ? "Skip commits off the default branch, and Demoman's own" : "Skip Demoman's own commits") : "Skip commits off the default branch"}
        id: guard${runsByHand(o.trigger) ? `\n        if: ${expr("github.event_name != 'workflow_dispatch'")}` : ""}
        env:
          SHA: ${sha}${onDefault ? `\n          DEFAULT_BRANCH: ${expr("github.event.repository.default_branch")}` : ""}
        run: |
${script}
`
    : ""
}      - uses: actions/setup-node@${SETUP_NODE}${ifEarly}
        with:
          node-version: 22
${kind === "daily" ? `${fetch}${freshStep}` : ""}${tools}      - uses: actions/cache@v4${ifRun}
        with:
          path: ~/.cache/ms-playwright
          key: playwright-${o.version}
      - name: Install Chromium${ifRun}
        run: ${npx} setup --browser-only
      - name: Install fonts${ifRun}
        run: sudo apt-get update && sudo apt-get install -y fonts-noto-core fonts-noto-color-emoji
${kind === "daily" ? "" : fetch}${deployedStep}      - name: Refresh the repo's flows${deliver ? "\n        id: refresh" : ""}${ifRun}
        run: ${npx} refresh${deliver ? " --hand-off demoman-handoff" : ""}${baseUrl}${outDir}${refreshEnv === "" ? "" : `\n        env:${refreshEnv}`}
${
  deliver && o.artifact === true
    ? `      - uses: actions/upload-artifact@v4
        if: ${expr(skipCond === null ? "always()" : `always() && ${skipCond}`)}
        with:
          name: demoman-videos
          path: demoman-out
`
    : ""
}${
  // Whether or not the artifact is on: a failed flow's report and last
  // still are the only record of where it broke. The check job
  // keeps them inside demoman-check.
  deliver
    ? `      - name: Keep what the failed flows showed
        if: ${expr(skipCond === null ? "failure()" : `failure() && ${skipCond}`)}
        uses: actions/upload-artifact@v4
        with:
          name: demoman-failed
          path: demoman-failed
          if-no-files-found: ignore
      - name: Hand off to the deliver job
        id: handoff
        if: ${expr(skipCond === null ? "!cancelled()" : `!cancelled() && ${skipCond}`)}
        env:
          REFRESH_OUTCOME: ${expr("steps.refresh.outcome")}
        run: |
${HANDOFF_SCRIPT.split("\n")
  .map((l) => `          ${l}`)
  .join("\n")}
      # !cancelled(): a red refresh (a flow failed) still hands off the rest.
      - uses: actions/upload-artifact@v4
        id: upload
        if: ${expr("!cancelled() && steps.handoff.outputs.present == 'true'")}
        with:
          name: demoman-handoff
          path: demoman-handoff
          include-hidden-files: true
          if-no-files-found: error
          retention-days: 3
      - name: Ready for the deliver job
        id: ready
        if: ${expr("!cancelled() && steps.upload.outcome == 'success'")}
        run: echo "ready=true" >> "$GITHUB_OUTPUT"
`
    : ""
}`;
}

/** The check's deployed URL: the newest successful deployment to
 *  $ENVIRONMENT that names an environment_url, written to the step's output. */
export const DEPLOYED_SCRIPT = `if ! ids=$(gh api -X GET "repos/$GITHUB_REPOSITORY/deployments" -f environment="$ENVIRONMENT" -f per_page=30 --jq '.[].id'); then
  echo "::error::The $ENVIRONMENT deployments could not be listed, so this check has no deployed app to record; re-run this check."
  exit 1
fi
url=""
for id in $ids; do
  if ! url=$(gh api "repos/$GITHUB_REPOSITORY/deployments/$id/statuses?per_page=30" --jq '[.[] | select(.state == "success" and (.environment_url // "") != "")][0].environment_url // ""'); then
    echo "::error::Deployment $id's statuses could not be read, so this check has no deployed app to record; re-run this check."
    exit 1
  fi
  if [ -n "$url" ]; then break; fi
done
if [ -z "$url" ]; then
  echo "::error::No successful deployment to $ENVIRONMENT names an environment_url, so this check has no deployed app to record; deploy to $ENVIRONMENT, then re-run this check."
  exit 1
fi
echo "This check records the newest successful $ENVIRONMENT deployment: $url"
echo "url=$url" >> "$GITHUB_OUTPUT"`;

export const DEPLOYMENT_MAIN =
  "--route main cannot go with a deployment trigger: the deployed commit is not a branch, so the refresh cannot commit on main from it. Use --route pr there, or a push, daily or manual trigger.";

/** The terminal's questions; null (or false from confirm) is a cancel. */
export type CiAsk = {
  /** Only the offered triggers, the default chosen first. */
  /** `note`: triggerNote's environments setup did not look for. */
  trigger(
    offers: TriggerOffer[],
    note: string | null,
  ): Promise<CiOptions["trigger"] | null>;
  route(branch: string): Promise<"pr" | "main" | null>;
  appHole(field: string, why: string): Promise<string | null>;
  /** Typed unseen. */
  secret(name: string, why: string): Promise<string | null>;
  /** Which of `names` to take from the file. */
  envFile(path: string, names: string[]): Promise<string[] | null>;
  confirm(lines: string[]): Promise<boolean>;
  /** The check's commands, asked apart from the plan: a yes runs them. */
  runCommands(lines: string[]): Promise<boolean>;
};

export interface CiIo {
  /** Null when there is no terminal to ask in. */
  ask: CiAsk | null;
  /** The repository's root, or why there is none. */
  root(): Promise<{ root: string } | { none: string }>;
  /** Everything the plan reads and does, `gh` bound to the root. */
  deps(root: string): Omit<CiDeps, "log" | "signal">;
  /** Paths are relative to the root. */
  exists(path: string): boolean;
  /** Ctrl-C while the check runs (R3); answers what restores it. */
  onInterrupt(stop: () => void): () => void;
  say(line: string): void;
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** `setup --ci [--trigger …] [--route pr|main] [--artifact] [--yes]
 *  [--env-file <path>] [--replace-secret <NAME>]…`: read and propose, ask the
 *  holes and missing values, check, show the plan, one confirmation, apply,
 *  watch. Returns the exit code. */
export async function ciSetup(args: string[], io: CiIo): Promise<number> {
  const stop = (why: string): number => {
    io.say(`Demoman setup stopped: ${why}`);
    return 1;
  };
  const cancelled = (): number => {
    io.say("Setup cancelled; nothing was written.");
    return 1;
  };
  const said = (s: CiStop): number => {
    if (s.reason === "checkStopped") {
      io.say(`Demoman setup ${s.detail}.`);
      return 1;
    }
    stop(s.detail);
    for (const l of (s.tail ?? "").split("\n")) if (l !== "") io.say(`  ${l}`);
    return 1;
  };
  let flags: {
    ci?: boolean;
    trigger?: string;
    route?: string;
    artifact?: boolean;
    yes?: boolean;
    "env-file"?: string;
    "replace-secret"?: string[];
  };
  try {
    ({ values: flags } = parseArgs({
      args,
      options: {
        ci: { type: "boolean" },
        trigger: { type: "string" },
        route: { type: "string" },
        artifact: { type: "boolean" },
        yes: { type: "boolean" },
        "env-file": { type: "string" },
        "replace-secret": { type: "string", multiple: true },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    return stop(`${messageOf(error)}.`);
  }
  const { route } = flags;
  if (route !== undefined && route !== "pr" && route !== "main")
    return stop(`--route is pr or main; got "${route}".`);
  const ask = flags.yes === true ? null : io.ask;
  const given = flags.trigger === undefined ? null : triggerOf(flags.trigger);
  if (ask === null && flags.yes !== true) {
    const missing = [
      ...(given === null
        ? ["--trigger release|daily|push|manual|<environment>"]
        : []),
      // Release and deployment triggers deliver by pull request only.
      ...(route === undefined && (given === null || mainCan(given))
        ? ["--route pr|main"]
        : []),
    ];
    return stop(
      `with no terminal to ask in, nothing was read or written: pass --yes to apply the plan with the defaults${missing.length > 0 ? `, and ${missing.join(" and ")} to choose otherwise` : ""}.`,
    );
  }
  const where = await io.root();
  if ("none" in where)
    return stop(
      `${where.none} — run setup --ci inside the repo the workflow is for.`,
    );
  const { root } = where;

  // Never said: every line the check or this door says is redacted by it.
  const values: SecretValues = new Map();
  const deps: CiDeps = {
    ...io.deps(root),
    log: (l) => io.say(redact(l, values)),
  };
  const choices: CiChoices = {
    ...(given === null ? {} : { trigger: given }),
    ...(route === undefined ? {} : { route }),
    ...(flags.artifact === true ? { artifact: true } : {}),
    ...(flags["replace-secret"] === undefined
      ? {}
      : { replaceSecrets: flags["replace-secret"] }),
  };

  // The trigger and route, asked from what the repo has on GitHub.
  if (
    ask !== null &&
    (choices.trigger === undefined || choices.route === undefined)
  ) {
    const facts = await deps.readGithub(root, { older: true });
    // A repo setup cannot go on with is said by the plan, before any question.
    // A workflow there that setup can read is updated as it runs; one it
    // cannot read is asked about, as a repo without one is.
    const keptAsFound =
      !("reason" in facts) &&
      facts.workflowOnDefault &&
      facts.workflowText !== undefined &&
      !("unreadable" in foundWorkflow(facts.workflowText));
    if (!("reason" in facts) && !keptAsFound && facts.setupBranch === null) {
      if (choices.trigger === undefined) {
        const offers = triggerOffers(facts);
        const t = await ask.trigger(
          route === "main" ? offers.filter((o) => mainCan(o.trigger)) : offers,
          triggerNote(facts),
        );
        if (t === null) return cancelled();
        choices.trigger = t;
      }
      if (choices.route === undefined && mainCan(choices.trigger)) {
        const r = await ask.route(facts.defaultBranch);
        if (r === null) return cancelled();
        choices.route = r;
      }
    }
  }

  // Plan; a hole or a missing value is asked once, then planned again.
  // An app.json the default branch does not hold may be an agent's draft,
  // committed or not: its commands are shown, and asked about, before the
  // check runs them. Not the holes the person just typed here.
  // --yes approves them, as it approves the plan.
  const approveCheck = async (
    app: AppSpec,
    onBase: boolean,
  ): Promise<CiStop | null> => {
    if (onBase || choices.appBy === "person") return null;
    const lines = checkQuestion(app);
    if (ask === null) {
      for (const l of lines) io.say(l);
      return null;
    }
    return (await ask.runCommands(lines))
      ? null
      : {
          reason: "checkDeclined",
          detail: "the app's commands were not approved; nothing was run",
        };
  };
  const handled = new Set<string>();
  let plan: CiPlan | CiStop;
  for (;;) {
    const abort = new AbortController();
    const restore = io.onInterrupt(() => abort.abort());
    try {
      plan = await planCiSetup(
        root,
        choices,
        { ...deps, signal: abort.signal, approveCheck },
        values,
      );
    } finally {
      restore();
    }
    // Only the check stops on the signal; a Ctrl-C anywhere else in the
    // pass still ends setup here, before any further question.
    if (
      abort.signal.aborted &&
      !("reason" in plan && plan.reason === "checkStopped")
    )
      return cancelled();
    if (!("reason" in plan)) break;
    if (handled.has(plan.reason)) return said(plan);
    handled.add(plan.reason);
    if (plan.reason === "appHoles" && plan.proposal !== undefined) {
      if (ask === null)
        return stop(
          `${plan.detail}; write them in ${APP_FILE}, then run setup again.`,
        );
      const filled = await fillHoles(plan.proposal, ask);
      if (filled === null) return cancelled();
      if ("refused" in filled) return stop(filled.refused);
      choices.app = filled.app;
      choices.appBy = "person";
    } else if (plan.reason === "secretMissing" && plan.secrets !== undefined) {
      let missing = plan.secrets;
      const path =
        flags["env-file"] ??
        (ask !== null && io.exists(".env") ? join(root, ".env") : undefined);
      let chosen: string[] = [];
      if (path !== undefined) {
        let names: string[];
        try {
          names = await envFileNames(path, missing);
        } catch (error) {
          return stop(
            `could not read ${path} (${messageOf(error)}); check the path, then run setup again.`,
          );
        }
        const picked =
          names.length === 0 || ask === null
            ? names
            : await ask.envFile(path, names);
        if (picked === null) return cancelled();
        chosen = picked;
        if (chosen.length > 0) choices.envFile = { path, names: chosen };
        missing = missing.filter((m) => !chosen.includes(m.name));
      }
      if (ask === null) {
        if (chosen.length === 0) return said(plan);
      } else {
        for (const m of missing) {
          const v = await ask.secret(m.name, m.why);
          if (v === null) return cancelled();
          values.set(m.name, v);
        }
      }
    } else return said(plan);
  }

  // One confirmation, after the check (Decision 1).
  const lines = planLines(plan);
  if (ask === null) for (const l of lines) io.say(l);
  else if (!(await ask.confirm(lines))) return cancelled();

  const done = await applyCiSetup(plan, deps, values);
  if ("reason" in done) return said(done);
  for (const l of watchedLines(done.watched)) io.say(l);
  return done.watched !== null && "passed" in done.watched ? 0 : 1;
}

/** The setup run's verdict as lines; both doors say these. */
export function watchedLines(w: Watched | null): string[] {
  if (w === null || "unknown" in w)
    return [
      `Whether the setup run passed is unknown: ${w === null ? "it was not watched" : w.unknown.why}`,
    ];
  if ("passed" in w)
    return [
      `The setup run passed: ${w.passed.runUrl}`,
      `Its videos: ${w.passed.artifactUrl}`,
    ];
  if ("cancelled" in w)
    return [
      `The setup run was cancelled: ${w.cancelled.runUrl}; re-run it there.`,
    ];
  const f = w.failed;
  return [
    `The setup run failed on its "${f.step}" step: ${f.runUrl}`,
    ...f.tail
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => `  ${l}`),
    ...(f.failedRuns !== null
      ? [
          f.gaveUp
            ? `${f.failedRuns} setup runs have failed on ${SETUP_BRANCH}, the most setup tries: fix the step above in the pull request yourself, or close it and run setup again.`
            : `${f.failedRuns} of 3 setup runs have failed: fix the step above and push to ${SETUP_BRANCH} to run it again.`,
        ]
      : f.note === undefined
        ? ["How many setup runs have failed is unknown."]
        : []),
    ...(f.note === undefined ? [] : [f.note]),
  ];
}

/** Each hole in the proposed app.json, asked; null is a cancel. */
async function fillHoles(
  p: AppProposal,
  ask: CiAsk,
): Promise<{ app: AppSpec } | { refused: string } | null> {
  const draft: Record<string, unknown> & { env: Record<string, string> } =
    structuredClone(p.draft);
  for (const h of p.holes) {
    const env = /^env\.(.+)$/.exec(h.field)?.[1];
    if (h.field !== "start" && h.field !== "url" && env === undefined)
      return {
        refused: `${h.field}: ${h.why}; fix it, or write ${APP_FILE}, then run setup again.`,
      };
    const got = await ask.appHole(h.field, h.why);
    if (got === null) return null;
    if (env === undefined) draft[h.field] = got;
    else draft.env[env] = got;
  }
  const parsed = parseApp(JSON.stringify(draft), APP_FILE);
  return parsed.ok
    ? { app: parsed.app }
    : {
        refused: `${parsed.detail}; run setup again and answer it, or write ${APP_FILE}.`,
      };
}

/** Whether `--route main` can go with the trigger. */
const mainCan = (t: CiOptions["trigger"]): boolean =>
  t === "push" || t === "daily" || t === "manual";

/** A `--trigger` value: the four words are triggers,
 *  `deployment:<name>` an environment of any name, and any other word an
 *  environment as before. */
function triggerOf(given: string): CiOptions["trigger"] {
  if (
    given === "push" ||
    given === "release" ||
    given === "daily" ||
    given === "manual"
  )
    return given;
  return {
    deployment: given.startsWith("deployment:") ? given.slice(11) : given,
  };
}
