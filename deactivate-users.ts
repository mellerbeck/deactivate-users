/**
 * Tulip batch user deactivation, driven by user names.
 *
 * For each name it: resolves the name to a user id via the Users API
 * (strict exact match - skips anything that is not exactly one user), then
 * deactivates that user by driving the account-settings profile page in a
 * logged-in browser session (Tulip exposes no write route for deactivation).
 *
 * One-time setup - capture a logged-in session:
 *   npx playwright codegen --save-storage=tulip-auth.json https://<your-instance>.tulip.co
 *   (log in in the window that opens, then close it)
 *
 * Run:
 *   export TULIP_BASE=https://<your-instance>.tulip.co
 *   export TULIP_API_KEY=...        # API token key (Basic auth username)
 *   export TULIP_API_SECRET=...     # API token secret (password)
 *   export TULIP_AUTH=tulip-auth.json   # optional, this is the default
 *
 *   # names as arguments:
 *   npx tsx deactivate-users.ts "Jane Doe" "John Smith"
 *   # or one name per line in a file:
 *   npx tsx deactivate-users.ts --file names.txt
 *   # preview without clicking anything:
 *   npx tsx deactivate-users.ts --file names.txt --dry-run
 */

import { readFileSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

function required(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing required env var: ${name}`);
    process.exit(1);
  }
  return v;
}

const BASE = required("TULIP_BASE");
const API_KEY = required("TULIP_API_KEY");
const API_SECRET = required("TULIP_API_SECRET");
const STORAGE = process.env.TULIP_AUTH ?? "tulip-auth.json";
const HEADLESS = process.env.HEADLESS === "1";
// Only users holding this role are eligible. Override with TULIP_ROLE if needed.
const TARGET_ROLE = process.env.TULIP_ROLE ?? "operator";
const AUTH = "Basic " + Buffer.from(`${API_KEY}:${API_SECRET}`).toString("base64");

interface TulipUser {
  id: string;
  name?: { full?: string };
  email?: { address?: string };
  badgeId?: string;
  workspaceRoleAssignments?: { workspaceId?: string; userRoleId?: string }[];
  globalRoleId?: string;
}

interface UserListResponse {
  items: TulipUser[];
  count: number;
}

function profileUrl(userId: string): string {
  return `${BASE}/account-settings/users/profile/${userId}`;
}

async function listUsers(params: Record<string, string>): Promise<UserListResponse> {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`${BASE}/api/users/v1/users?${qs}`, {
    headers: { Authorization: AUTH, Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`Tulip API ${res.status} ${res.statusText}: ${await res.text()}`);
  }
  return (await res.json()) as UserListResponse;
}

type Resolution =
  | { name: string; status: "ok"; users: TulipUser[] }
  | { name: string; status: "not_found" }
  | { name: string; status: "wrong_role" }
  | { name: string; status: "ambiguous"; candidates: TulipUser[] };

function hasRole(u: TulipUser, role: string): boolean {
  return (u.workspaceRoleAssignments ?? []).some((a) => a.userRoleId === role);
}

/**
 * Exact match on full name, restricted to TARGET_ROLE.
 *   0 name matches        -> not found
 *   matches, none in role -> wrong role, skipped
 *   1 in role             -> ok
 *   2+ sharing one badge  -> ok (duplicate records for the same person)
 *   2+ otherwise          -> ambiguous, skipped
 */
async function resolveByName(name: string): Promise<Resolution> {
  const escaped = name.replace(/'/g, "''");
  const { items: all } = await listUsers({ filter: `name/full eq '${escaped}'`, limit: "20" });
  if (all.length === 0) return { name, status: "not_found" };

  const items = all.filter((u) => hasRole(u, TARGET_ROLE));
  if (items.length === 0) return { name, status: "wrong_role" };

  if (items.length === 1) return { name, status: "ok", users: items };

  // Multiple matches: only safe to deactivate all if they share one non-empty
  // badge id. Differing or missing badges stay ambiguous.
  const badges = new Set(items.map((u) => u.badgeId ?? ""));
  if (badges.size === 1 && !badges.has("")) {
    return { name, status: "ok", users: items };
  }
  return { name, status: "ambiguous", candidates: items };
}

/** The three UI hops on an already-open profile page. */
async function deactivateOnPage(page: Page, userId: string): Promise<void> {
  await page.goto(profileUrl(userId), { waitUntil: "domcontentloaded" });

  if (page.url().includes("/login")) {
    throw new Error(
      `Session expired. Re-capture auth state:\n` +
        `  npx playwright codegen --save-storage=${STORAGE} ${BASE}`,
    );
  }

  // Hop 1: wait for + open the "..." actions menu (accessible name "Menu").
  const menu = page.getByRole("button", { name: "Menu" });
  await menu.waitFor({ state: "visible", timeout: 20_000 });
  await menu.click();

  // Hop 2: the menu item renders in a portal, so match globally by exact text.
  await page.getByText("Deactivate User", { exact: true }).click();

  // Hop 3: confirm in the dialog. The confirm button's accessible name is
  // "deactivate-user" (its visible text is "Deactivate").
  const confirm = page.getByRole("button", { name: "deactivate-user", exact: true });
  await confirm.waitFor({ state: "visible", timeout: 10_000 });
  await confirm.click();

  // The dialog closing is our signal the deactivation actually went through.
  await confirm.waitFor({ state: "hidden", timeout: 10_000 });
}

interface CliArgs {
  names: string[];
  dryRun: boolean;
  exceptionsOnly: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const names: string[] = [];
  let dryRun = false;
  let exceptionsOnly = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--exceptions-only" || arg === "-x") {
      exceptionsOnly = true;
    } else if (arg === "--file") {
      const path = argv[++i];
      if (!path) {
        console.error("--file requires a path");
        process.exit(1);
      }
      const fromFile = readFileSync(path, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith("#"));
      names.push(...fromFile);
    } else {
      names.push(arg);
    }
  }
  return { names, dryRun, exceptionsOnly };
}

async function main(): Promise<void> {
  const { names, dryRun, exceptionsOnly } = parseArgs(process.argv.slice(2));

  if (names.length === 0) {
    console.error('Usage: npx tsx deactivate-users.ts "Jane Doe" ["John Smith" ...]');
    console.error("       npx tsx deactivate-users.ts --file names.txt [--dry-run] [--exceptions-only]");
    process.exit(1);
  }

  // Phase 1: resolve every name before touching the browser.
  if (!exceptionsOnly) console.log(`Resolving ${names.length} name(s)...\n`);
  const resolutions: Resolution[] = [];
  for (const name of names) {
    const r = await resolveByName(name);
    resolutions.push(r);
    if (r.status === "ok") {
      if (exceptionsOnly) continue;
      if (r.users.length === 1) {
        const u = r.users[0];
        console.log(`  OK          ${r.name}  ->  ${u.id}  (badge ${u.badgeId ?? "-"})`);
      } else {
        console.log(`  OK (x${r.users.length})     ${r.name}  ->  shared badge ${r.users[0].badgeId}, deactivating all:`);
        for (const u of r.users) {
          console.log(`                ${u.id}  <${u.email?.address ?? "no email"}>`);
        }
      }
    } else if (r.status === "not_found") {
      console.log(`  NOT FOUND   ${r.name}`);
    } else if (r.status === "wrong_role") {
      if (!exceptionsOnly) console.log(`  SKIPPED     ${r.name}  ->  matched, but not a "${TARGET_ROLE}"`);
    } else {
      console.log(`  AMBIGUOUS   ${r.name}  ->  ${r.candidates.length} matches, skipping:`);
      for (const c of r.candidates) {
        console.log(`               ${c.id}  ${c.name?.full}  <${c.email?.address ?? "no email"}>`);
      }
    }
  }

  const okResolutions = resolutions.filter(
    (r): r is Extract<Resolution, { status: "ok" }> => r.status === "ok",
  );
  const targets = okResolutions.flatMap((r) =>
    r.users.map((user) => ({ name: r.name, user })),
  );
  const skipped = resolutions.length - okResolutions.length;
  console.log(
    `\nResolved ${okResolutions.length} name(s) to ${targets.length} user(s) to deactivate, ${skipped} name(s) skipped.`,
  );

  if (dryRun) {
    console.log("\nDry run - nothing was deactivated.");
    return;
  }
  if (targets.length === 0) {
    console.log("\nNothing to do.");
    return;
  }

  // Phase 2: one browser session for the whole batch, continue past failures.
  let browser: Browser | undefined;
  let ctx: BrowserContext | undefined;
  const failures: { name: string; error: string }[] = [];
  let done = 0;

  try {
    browser = await chromium.launch({ headless: HEADLESS });
    ctx = await browser.newContext({ storageState: STORAGE });

    for (const t of targets) {
      const page = await ctx.newPage();
      try {
        await deactivateOnPage(page, t.user.id);
        done++;
        if (!exceptionsOnly) console.log(`  deactivated  ${t.name}  (${t.user.id})`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failures.push({ name: t.name, error: msg });
        console.log(`  FAILED       ${t.name}  (${t.user.id}): ${msg.split("\n")[0]}`);
      } finally {
        await page.close();
      }
    }
  } finally {
    await ctx?.close();
    await browser?.close();
  }

  console.log(`\nDone. ${done} deactivated, ${failures.length} failed, ${skipped} skipped at lookup.`);
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err?.message ?? err);
  process.exit(1);
});

export { resolveByName, deactivateOnPage, profileUrl };
