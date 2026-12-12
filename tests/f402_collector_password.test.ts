import { afterEach, expect, test } from "bun:test";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const roots: string[] = [];
const modulePath = resolve(
  import.meta.dir,
  "../lib/f402_collector_password.ts",
);
const original =
  '# private synthetic collector\nF402_ALLOW_ENV_CREDENTIALS=1\nF402_AGENT_ID=synthetic-owner\nF402_PASSWORD="old-synthetic"\nF402_BASE_URL=https://example.invalid\nF402_AUTHORIZATION=synthetic-authorization\nOTHER_VALUE=unchanged\n';
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "collector-password-test-"));
  roots.push(home);
  await chmod(home, 0o700);
  const directory = join(home, ".local/state/sportsdesk");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, "f402-session.env");
  await writeFile(file, original, { mode: 0o600 });
  return { home, directory, file };
}
async function update(home: string, password: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--eval",
      `const {updateF402CollectorPassword}=await import(${JSON.stringify(modulePath)});process.stdout.write(await updateF402CollectorPassword(await Bun.stdin.text()));`,
    ],
    {
      cwd: home,
      env: { HOME: home },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 15000,
    },
  );
  child.stdin.write(password);
  child.stdin.end();
  const result = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  return result;
}
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

test("preserves scope and all other lines, with private atomic replacement and native parser proof", async () => {
  const { home, directory, file } = await fixture();
  for (const password of [
    "synthetic-plain",
    "sp ace # = ! & ; |",
    "dollar$HOME${F402_AGENT_ID}",
    'quote"double',
    "quote'single",
    "tick`literal",
    "all\"three'quotes`",
    "slash\\value\\$dollar",
    "ñ字😀",
    " trailing ",
  ]) {
    expect({ password, result: await update(home, password) }).toEqual({
      password,
      result: "saved",
    });
    const contents = await readFile(file, "utf8");
    expect(
      contents.split("\n").filter((line) => !line.startsWith("F402_PASSWORD=")),
    ).toEqual(
      original.split("\n").filter((line) => !line.startsWith("F402_PASSWORD=")),
    );
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(directory)).toEqual(["f402-session.env"]);
  }
});

test("rejects line injection and empty passwords before changing the file", async () => {
  const { home, file } = await fixture();
  for (const password of [
    "",
    "a\nF402_AGENT_ID=other",
    "a\rbroken",
    "all\"three'quotes`#comment",
    "a\0b",
    "x".repeat(4097),
  ])
    expect(await update(home, password)).toBe("rejected");
  expect(await readFile(file, "utf8")).toBe(original);
});

test("fails closed for permissions, symlinks, hardlinks, duplicates and dependent values", async () => {
  const { home, directory, file } = await fixture();
  await chmod(file, 0o644);
  expect(await update(home, "new")).toBe("rejected");
  await chmod(file, 0o600);
  await link(file, join(directory, "linked"));
  expect(await update(home, "new")).toBe("rejected");
  await rm(join(directory, "linked"));
  await rm(file);
  await writeFile(join(directory, "target"), original, { mode: 0o600 });
  await symlink(join(directory, "target"), file);
  expect(await update(home, "new")).not.toBe("saved");
  expect(await readFile(join(directory, "target"), "utf8")).toBe(original);
  await rm(file);
  for (const contents of [
    original + "F402_AGENT_ID=other\n",
    original.replace(
      "F402_ALLOW_ENV_CREDENTIALS=1",
      "F402_ALLOW_ENV_CREDENTIALS=0",
    ),
    original + "DERIVED=$F402_PASSWORD\n",
  ]) {
    await writeFile(file, contents, { mode: 0o600 });
    expect(await update(home, "new")).toBe("rejected");
    expect(await readFile(file, "utf8")).toBe(contents);
  }
});

test("respects another writer's lock and never removes it", async () => {
  const { home, directory, file } = await fixture();
  const lock = file + ".password-update.lock";
  await writeFile(lock, "synthetic-lock", { mode: 0o600 });
  expect(await update(home, "new")).toBe("unavailable");
  expect(await readFile(lock, "utf8")).toBe("synthetic-lock");
  expect(await readFile(file, "utf8")).toBe(original);
  expect((await readdir(directory)).length).toBe(2);
});

test("rejects unsafe parent directories and returns unavailable when collector is absent", async () => {
  const { home, directory, file } = await fixture();
  await chmod(directory, 0o777);
  expect(await update(home, "new")).toBe("rejected");
  await chmod(directory, 0o700);
  await rm(file);
  expect(await update(home, "new")).toBe("unavailable");
});

test("concurrent updates serialize with an exclusive lock", async () => {
  const { home, directory } = await fixture();
  const results = await Promise.all([
    update(home, "first-synthetic"),
    update(home, "second-synthetic"),
  ]);
  expect(results.sort()).toEqual(["saved", "unavailable"]);
  expect(await readdir(directory)).toEqual(["f402-session.env"]);
});

test("preserves CRLF and does not auto-load neighboring env files", async () => {
  const { home, directory, file } = await fixture();
  await writeFile(file, original.replaceAll("\n", "\r\n"), { mode: 0o600 });
  await writeFile(
    join(directory, ".env"),
    "F402_AGENT_ID=unrelated-owner\nF402_PASSWORD=unrelated\n",
    { mode: 0o600 },
  );
  expect(await update(home, 'synthetic"quote')).toBe("saved");
  expect(
    (await readFile(file, "utf8")).replace(/^F402_PASSWORD=.*\r\n/m, ""),
  ).toBe(
    original.replaceAll("\n", "\r\n").replace(/^F402_PASSWORD=.*\r\n/m, ""),
  );
});
