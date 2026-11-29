/**
 * Runnable check for the verification round's N-01 (one member using up
 * Turnkey's shared rate and signing quota): can a Turnkey usage control cap
 * a member's signing, for activities a member's session makes under Bench's
 * session profile, and where must the control, and what refers to it, live?
 * The parent organization can't change anything inside a member's
 * sub-organization once it is made, and a sub-organization's creation
 * carries no controls or policies, so the answer decides whether Bench can
 * set such a cap itself.
 *
 *   ~/.config/bench/turnkey-test/run.sh repo <worktree> scripts/checks/turnkey/usage-controls.ts
 *     [--only u1,u2,u3,u4,u5] [--reference '<expression, ID for the control>']
 *
 * On the user's TEST Turnkey organization only (settings from
 * `.env.turnkey-test`), in scratch sub-organizations made here and deleted
 * at the end. Prints no key. Turnkey's documents disagree on this feature
 * (read offline 2026-11-28): the installed SDK calls it a "velocity
 * control" (create_velocity_control, an aggregation with an operator and a
 * threshold, grouped by user); the docs' API reference calls it a "usage
 * control" with the same aggregation but lists no endpoint; Turnkey's SDK of
 * 2026-11-16 has create_usage_control with a "budget" (method, limit,
 * window) and no filter. None documents how a policy refers to one beyond
 * "Policies reference it as controls.<identifier>". So each step tries
 * what each says, and prints what Turnkey answers:
 *
 * - U1 (reads): which of list_usage_controls and list_velocity_controls
 *   answer on the parent.
 * - U2: a control in the parent organization, counting executed
 *   activities (SIGN_TRANSACTION where a filter can be given), at most
 *   LIMIT in a rolling WINDOW, one bucket per user where it can be said:
 *   each shape in turn, newest first, the first Turnkey takes kept. Its
 *   stored form is printed (whether it is per user, or shared).
 * - U3: the parent key making a control inside a member's sub-organization
 *   (expected refused: then a control there could only be the member's).
 * - U4: how a condition may refer to the control: each candidate (or the
 *   one given with --reference) in a policy of the parent, made and deleted
 *   at once, never in force (its consensus names no user). A condition Turnkey
 *   takes at creation is one its parser reads, not one it understands.
 * - U5 (signs memos that can never land; spends the signing quota): a
 *   member's session (STAMP_LOGIN of a scratch sub-organization's root key,
 *   as Bench's sessions are a root user's) signs up to LIMIT + 1 memos,
 *   (b) under a scratch profile whose scope is Bench's and the reference to
 *   the parent's control, then a second member under it once; (a) under
 *   Bench's own profile, the control in force but referred to by nothing;
 *   (c) under a scratch profile referring to a control the sub-organization's
 *   own root made inside it. Where a signature is refused, which one, and
 *   Turnkey's words. If the quota is used up, U5 says so and stops: nothing
 *   about the controls can be seen until it resets. A control that counts
 *   every activity counts the login too, so its first refusal may come a
 *   signature early.
 *
 * Scratch session profiles stay in the test organization (Turnkey deletes
 * none); their names start "bench-usage-check-". Exit code 0 when every
 * step ran; the last lines say what it settles.
 */
import {
  SESSION_PROFILE_NAME,
  SESSION_PROFILE_SCOPE,
} from "../../../app/lib/server/session-profile";
import {
  deleteScratch,
  done,
  keyStamper,
  line,
  memoTransaction,
  organizationId,
  overQuota,
  parent,
  parentKey,
  raw,
  rawActivity,
  said,
  scratchCount,
  scratchSubOrganization,
  signs,
  stampLogin,
  why,
  type Scratch,
  type Stamper,
} from "./check-kit";

/** At most this many counted activities in the window. */
const LIMIT = 2;
const WINDOW_SECONDS = 600;
const stamp = Date.now().toString(36);

type Shape = {
  label: string;
  kind: "usage" | "velocity";
  parameters: (identifier: string) => Record<string, unknown>;
};
const SIGN_FILTER = {
  filter: { activity: [{ activityType: "ACTIVITY_TYPE_SIGN_TRANSACTION_V2" }] },
};
const SHAPES: Shape[] = [
  {
    label: "a usage control with a budget (Turnkey's SDK of 2026-11-16)",
    kind: "usage",
    parameters: (identifier) => ({
      name: `Bench check ${identifier}`,
      identifier,
      dataSource: { activityExecution: {} },
      budget: {
        method: "USAGE_CONTROL_AGGREGATION_METHOD_COUNT",
        limit: String(LIMIT),
        window: { rolling: { duration: WINDOW_SECONDS } },
      },
    }),
  },
  {
    label: "a usage control with an aggregation (the docs' API reference)",
    kind: "usage",
    parameters: (identifier) => ({
      name: `Bench check ${identifier}`,
      identifier,
      dataSource: { activityExecution: SIGN_FILTER },
      aggregation: {
        method: "USAGE_CONTROL_AGGREGATION_METHOD_COUNT",
        operator: "USAGE_CONTROL_AGGREGATION_OPERATOR_LESS_THAN",
        threshold: String(LIMIT),
        window: { rolling: { duration: WINDOW_SECONDS } },
        groupBy: { user: {} },
      },
    }),
  },
  {
    label: "a velocity control (the installed SDK, @turnkey/http 6.7.0)",
    kind: "velocity",
    parameters: (identifier) => ({
      name: `Bench check ${identifier}`,
      identifier,
      dataSource: { activityExecution: SIGN_FILTER },
      aggregation: {
        method: "VELOCITY_CONTROL_AGGREGATION_METHOD_COUNT",
        operator: "VELOCITY_CONTROL_AGGREGATION_OPERATOR_LESS_THAN",
        threshold: String(LIMIT),
        window: { rolling: { duration: WINDOW_SECONDS } },
        groupBy: { user: {} },
      },
    }),
  },
];
const PATHS = {
  usage: {
    list: "/public/v1/query/list_usage_controls",
    get: "/public/v1/query/get_usage_control",
    create: "/public/v1/submit/create_usage_control",
    createType: "ACTIVITY_TYPE_CREATE_USAGE_CONTROL",
    remove: "/public/v1/submit/delete_usage_controls",
    removeType: "ACTIVITY_TYPE_DELETE_USAGE_CONTROLS",
    idField: "usageControlId",
    idsField: "usageControlIds",
  },
  velocity: {
    list: "/public/v1/query/list_velocity_controls",
    get: "/public/v1/query/get_velocity_control",
    create: "/public/v1/submit/create_velocity_control",
    createType: "ACTIVITY_TYPE_CREATE_VELOCITY_CONTROL",
    remove: "/public/v1/submit/delete_velocity_controls",
    removeType: "ACTIVITY_TYPE_DELETE_VELOCITY_CONTROLS",
    idField: "velocityControlId",
    idsField: "velocityControlIds",
  },
} as const;

/** How a condition might refer to a control; ID stands for its identifier, LIMIT for the limit. */
const CANDIDATES = [
  "controls.ID",
  "controls.ID == true",
  "controls.ID.allowed",
  "controls.ID.within_budget",
  "!controls.ID.exceeded",
  "controls.ID.remaining > 0",
  "controls.ID.count < LIMIT",
  "controls.ID.value < LIMIT",
  "controls.ID.usage < LIMIT",
];
const referenceTo = (template: string, identifier: string) =>
  template.replaceAll("ID", identifier).replaceAll("LIMIT", String(LIMIT));

/** A control made here: where, which kind, its id and identifier, and who made it. */
type Made = {
  organization: string;
  kind: "usage" | "velocity";
  id: string;
  identifier: string;
  stamper: Stamper;
};
const controls: Made[] = [];

/** The id of the control an activity made, wherever its result puts it. */
function controlIdOf(activity: Record<string, unknown> | undefined) {
  const result = activity?.result as
    Record<string, Record<string, unknown>> | undefined;
  for (const inner of Object.values(result ?? {}))
    for (const [field, value] of Object.entries(inner ?? {}))
      if (/ControlId$/.test(field) && typeof value === "string") return value;
  return "";
}

/** Makes a control in `organization` with `shape`, stamped by `stamper`; null and Turnkey's words when it is refused. */
async function makeControl(
  organization: string,
  shape: Shape,
  identifier: string,
  stamper: Stamper
): Promise<{ made: Made | null; answer: string }> {
  const paths = PATHS[shape.kind];
  const answer = await rawActivity(
    paths.create,
    paths.createType,
    organization,
    shape.parameters(identifier),
    stamper
  );
  if (!done(answer))
    return {
      made: null,
      answer: answer.activity
        ? `${answer.activity.status}: ${JSON.stringify(answer.activity.failure ?? {}).slice(0, 200)}`
        : said(answer),
    };
  const made = {
    organization,
    kind: shape.kind,
    id: controlIdOf(answer.activity),
    identifier,
    stamper,
  };
  controls.push(made);
  return { made, answer: "made" };
}

async function deleteControls() {
  for (const control of controls.splice(0)) {
    const paths = PATHS[control.kind];
    const answer = await rawActivity(
      paths.remove,
      paths.removeType,
      control.organization,
      { [paths.idsField]: [control.id] },
      control.stamper
    );
    if (!done(answer))
      console.log(
        `note: the control ${control.identifier} in ${control.organization} stays: ${said(answer)}`
      );
  }
}

/** Signs up to `count` memos with `session`; what each did, and the first refusal's number. */
async function signSeveral(
  sub: Scratch,
  session: Parameters<typeof signs>[0],
  count: number
) {
  const results: string[] = [];
  for (let i = 1; i <= count; i++) {
    const result = await signs(
      session,
      sub.id,
      sub.wallet,
      memoTransaction(sub.wallet, `round3 usage check ${i}`)
    );
    results.push(result);
    if (result !== "signs") break;
  }
  const refusedAt = results.findIndex((result) => result !== "signs");
  return { results, refusedAt: refusedAt < 0 ? null : refusedAt + 1 };
}

/** A scratch session profile: Bench's scope and `clause`, 15 minutes. It stays in the organization. */
async function scratchProfile(label: string, clause: string) {
  const name = `bench-usage-check-${label}-${stamp}`;
  try {
    const made = (await parent.createSessionProfile({
      organizationId,
      sessionProfileName: name,
      scope: `${SESSION_PROFILE_SCOPE} && (${clause})`,
      expirationSeconds: "900",
      notes:
        "Bench's round-3 usage-control check (scratch; never used for members)",
    })) as { sessionProfileId?: string };
    return { name, id: made.sessionProfileId ?? "", refused: "" };
  } catch (error) {
    return { name, id: "", refused: why(error) };
  }
}

async function main() {
  const onlyAt = process.argv.indexOf("--only");
  const want = (step: string) =>
    onlyAt < 0 || process.argv[onlyAt + 1].split(",").includes(step);
  const referenceAt = process.argv.indexOf("--reference");
  const givenReference = referenceAt < 0 ? null : process.argv[referenceAt + 1];
  const settled: string[] = [];
  const parentStamper = keyStamper(parentKey);

  // U1: which endpoints answer.
  const answering: Array<"usage" | "velocity"> = [];
  if (want("u1") || want("u2")) {
    for (const kind of ["usage", "velocity"] as const) {
      const answer = await raw(
        PATHS[kind].list,
        { organizationId },
        parentStamper
      );
      const listed = Array.isArray(answer.body.usageControls)
        ? answer.body.usageControls.length
        : Array.isArray(answer.body.velocityControls)
          ? answer.body.velocityControls.length
          : null;
      line(
        "U1",
        `${PATHS[kind].list}: ${answer.status === 200 ? `answers, ${listed ?? "?"} control(s)` : `refused: ${said(answer)}`}`
      );
      if (answer.status === 200) answering.push(kind);
    }
    if (answering.length === 0)
      settled.push(
        "Turnkey answers no usage or velocity control listing here: Bench can't set a cap itself; the runbook stands (alerts, then Turnkey's support)."
      );
  }

  // U2: a control in the parent.
  let parentControl: Made | null = null;
  let shape: Shape | null = null;
  if (want("u2")) {
    for (const candidate of SHAPES) {
      const { made, answer } = await makeControl(
        organizationId,
        candidate,
        `bench_cap_parent_${stamp}`,
        parentStamper
      );
      line("U2", `${candidate.label}: ${answer}`);
      if (made) {
        parentControl = made;
        shape = candidate;
        break;
      }
    }
    if (parentControl) {
      const paths = PATHS[parentControl.kind];
      const read = await raw(
        paths.get,
        { organizationId, [paths.idField]: parentControl.id },
        parentStamper
      );
      line("U2", `as stored: ${JSON.stringify(read.body).slice(0, 900)}`);
    } else
      settled.push("No shape of control was taken in the parent organization.");
  }

  // U3: the parent key inside a member's sub-organization.
  let member: Scratch | null = null;
  if (want("u3") && shape) {
    member = await scratchSubOrganization("u3");
    const { made, answer } = await makeControl(
      member.id,
      shape,
      `bench_cap_by_parent_${stamp}`,
      parentStamper
    );
    line(
      "U3",
      `the parent key making a control inside a member's sub-organization: ${made ? "made (the parent can)" : `refused: ${answer}`}`
    );
  }

  // U4: how a condition may refer to a control.
  let reference: string | null = givenReference;
  if (want("u4") && parentControl) {
    for (const template of givenReference ? [givenReference] : CANDIDATES) {
      const expression = referenceTo(template, parentControl.identifier);
      try {
        const made = (await parent.createPolicy({
          organizationId,
          policyName: `bench-usage-check-${stamp}`,
          effect: "EFFECT_ALLOW",
          condition: `activity.type == 'ACTIVITY_TYPE_NONE_FOR_THIS_CHECK' && (${expression})`,
          consensus:
            "approvers.any(user, user.id == '00000000-0000-4000-8000-000000000000')",
          notes: "Bench's round-3 usage-control check; deleted at once",
        })) as { policyId?: string };
        line("U4", `${template}: taken in a policy's condition`);
        reference ??= template;
        if (made.policyId)
          await parent
            .deletePolicy({ organizationId, policyId: made.policyId })
            .catch((error: unknown) =>
              console.log(
                `note: the policy ${made.policyId} stays: ${why(error)}`
              )
            );
      } catch (error) {
        line("U4", `${template}: refused: ${why(error)}`);
      }
    }
    if (!reference)
      settled.push(
        "No reference to a control was taken in a condition: a profile's scope can't refer to one, as far as these words go."
      );
  }

  // U5: a member's session signing.
  if (want("u5") && parentControl && shape) {
    const { sessionProfiles } = await parent.getSessionProfiles({
      organizationId,
    });
    const bench = sessionProfiles.find(
      (p) =>
        p.sessionProfileName === SESSION_PROFILE_NAME &&
        p.scope === SESSION_PROFILE_SCOPE
    );
    const signsAt = (refusedAt: number | null) =>
      refusedAt === null
        ? "every one signed"
        : `signature ${refusedAt} refused`;
    let stopped = false;
    /** One variant's steps: a failure is printed, and the next variant goes on. */
    const attempt = async (label: string, steps: () => Promise<void>) => {
      try {
        await steps();
      } catch (error) {
        line(label, `failed: ${why(error)}`);
      }
    };

    // (b) A scratch profile referring to the parent's control.
    if (reference)
      await attempt("U5b", async () => {
        const profile = await scratchProfile(
          "parent",
          referenceTo(reference, parentControl.identifier)
        );
        if (!profile.id) {
          line(
            "U5b",
            `the profile ${profile.name} wasn't made: ${profile.refused}`
          );
          settled.push(
            `A profile's scope doesn't take "${reference}" (U5b): ${profile.refused}`
          );
        } else {
          line("U5b", `the profile ${profile.name} (${profile.id}) was made`);
          const b = await scratchSubOrganization("u5b");
          const first = await signSeveral(
            b,
            (await stampLogin(b, { profile: profile.id, invalidate: true }))
              .session,
            LIMIT + 1
          );
          line(
            "U5b",
            `a member under it: ${signsAt(first.refusedAt)}; ${first.results.join(" | ")}`
          );
          const c = await scratchSubOrganization("u5b2");
          const second = await signSeveral(
            c,
            (await stampLogin(c, { profile: profile.id, invalidate: true }))
              .session,
            1
          );
          line(
            "U5b",
            `then another member under it: ${signsAt(second.refusedAt)}; ${second.results.join(" | ")}`
          );
          if (first.results.some(overQuota) || second.results.some(overQuota))
            settled.push("Not settled: the signing quota was used up (U5b).");
          else if (first.refusedAt === 1)
            settled.push(
              `Refused from the first signature (U5b): either Turnkey doesn't evaluate "${reference}" as true, or the control's budget is one shared bucket already used by the check's own activities (U2's stored form says which: one bucket per user is what a per-member cap needs).`
            );
          else if (first.refusedAt === null)
            settled.push(
              "A control in the parent, referred to from a profile's scope, doesn't cap a member's session (U5b): every signature went."
            );
          else if (second.refusedAt === null)
            settled.push(
              `A control in the parent, referred to from Bench's profile's scope, caps each member's session apart (U5b: refused at signature ${first.refusedAt}, the next member still signs): Bench can set this cap itself, with a new profile and one control, and no change to sub-organizations.`
            );
          else
            settled.push(
              "A control in the parent caps all members together, not each apart (U5b): one member would use up everyone's budget; not usable as a per-member cap."
            );
        }
      });

    // (a) Bench's own profile: the control is referred to by nothing.
    if (bench)
      await attempt("U5a", async () => {
        const a = await scratchSubOrganization("u5a");
        const session = await stampLogin(a, {
          profile: bench.sessionProfileId,
          invalidate: true,
        });
        const outcome = await signSeveral(a, session.session, LIMIT + 1);
        line(
          "U5a",
          `under Bench's own profile, the control in force: ${signsAt(outcome.refusedAt)}; ${outcome.results.join(" | ")}`
        );
        if (outcome.results.some(overQuota)) {
          line(
            "U5",
            "stopped: the test organization's signing quota is used up, so nothing about the controls can be seen until it resets"
          );
          settled.push("Not settled: the signing quota was used up (U5).");
          stopped = true;
        } else if (outcome.refusedAt !== null)
          settled.push(
            `A control acts alone, referred to by nothing: Bench's own sessions were refused at signature ${outcome.refusedAt} (U5a).`
          );
      });
    else line("U5a", `no "${SESSION_PROFILE_NAME}" profile here: skipped`);

    // (c) A control the member's own root made inside the sub-organization.
    if (!stopped && reference)
      await attempt("U5c", async () => {
        const d = await scratchSubOrganization("u5c");
        const { made, answer } = await makeControl(
          d.id,
          shape,
          `bench_cap_inside_${stamp}`,
          keyStamper(d.rootKey)
        );
        line(
          "U5c",
          `the member's own root making a control inside: ${made ? "made" : `refused: ${answer}`}`
        );
        if (made) {
          const profile = await scratchProfile(
            "inside",
            referenceTo(reference, made.identifier)
          );
          if (!profile.id)
            line(
              "U5c",
              `the profile ${profile.name} wasn't made: ${profile.refused}`
            );
          else {
            const outcome = await signSeveral(
              d,
              (await stampLogin(d, { profile: profile.id, invalidate: true }))
                .session,
              LIMIT + 1
            );
            line(
              "U5c",
              `under a profile referring to it: ${signsAt(outcome.refusedAt)}; ${outcome.results.join(" | ")}`
            );
            if (
              outcome.refusedAt !== null &&
              outcome.refusedAt > 1 &&
              !outcome.results.some(overQuota)
            )
              settled.push(
                "A control inside a member's sub-organization caps their session (U5c), but only that member's own root could make it there, and a sub-organization's creation carries none: Bench can't set it without access inside each one (delegated access, not chosen)."
              );
          }
        }
      });
  }
  if (member) line("", `scratch member ${member.id} for U3`);

  console.log("");
  console.log("What this settles:");
  for (const text of settled.length > 0
    ? settled
    : ["Nothing decisive: read the lines above."])
    console.log(`- ${text}`);
}

main()
  .catch((error: unknown) => {
    console.error(`stopped: ${why(error)}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await deleteControls();
    const count = scratchCount();
    await deleteScratch();
    console.log(
      `deleted ${count} scratch sub-organization(s); scratch profiles named bench-usage-check-${stamp} stay`
    );
  });
