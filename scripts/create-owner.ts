import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { Client } from "pg";
import { createOwnerAccount } from "../src/lib/auth-core";
import { requireDatabaseUrl } from "./load-env";

async function ask(label: string, fallback: string | undefined): Promise<string> {
  if (fallback && fallback.trim()) return fallback.trim();
  if (!stdin.isTTY) {
    console.error(`${label} is required. Set it in the environment when stdin is not a terminal.`);
    process.exit(1);
  }
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    return (await rl.question(`${label}: `)).trim();
  } finally {
    rl.close();
  }
}

function askPassword(fallback: string | undefined): Promise<string> {
  if (fallback && fallback.length > 0) return Promise.resolve(fallback);
  if (!stdin.isTTY) {
    console.error("OWNER_PASSWORD is required when stdin is not a terminal.");
    process.exit(1);
  }
  return new Promise((resolve) => {
    stdout.write("Password: ");
    const chars: string[] = [];
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (key: string) => {
      if (key === "\u0003") process.exit(1);
      if (key === "\r" || key === "\n") {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.off("data", onData);
        stdout.write("\n");
        resolve(chars.join(""));
        return;
      }
      if (key === "\u007f" || key === "\b") {
        chars.pop();
        return;
      }
      chars.push(key);
    };
    stdin.on("data", onData);
  });
}

async function main(): Promise<void> {
  const displayName = await ask("Display name", process.env.OWNER_DISPLAY_NAME);
  const username = await ask("Username", process.env.OWNER_USERNAME);
  const phoneRaw =
    process.env.OWNER_PHONE ??
    (stdin.isTTY ? await ask("Phone (optional, press enter to skip)", "") : "");
  const password = await askPassword(process.env.OWNER_PASSWORD);
  const client = new Client({
    connectionString: requireDatabaseUrl(),
    application_name: "selection-create-owner",
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    try {
      await createOwnerAccount(client, {
        displayName,
        username,
        phone: phoneRaw.trim() ? phoneRaw.trim() : null,
        password,
      });
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
    console.log(`Owner ${username.trim().toLowerCase()} can sign in. The password was not printed.`);
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message.split("\n")[0] : "Could not create the owner.";
  console.error(message);
  process.exit(1);
});
