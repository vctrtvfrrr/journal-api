const echo = (state: "echo" | "-echo") => {
  if (process.stdin.isTTY) Bun.spawnSync(["stty", state], { stdin: "inherit" });
};

process.stderr.write("Master password: ");
echo("-echo");
let password = "";
try {
  for await (const line of console) {
    password = line;
    break;
  }
} finally {
  echo("echo");
  process.stderr.write("\n");
}

if (!password) {
  console.error("The master password must not be empty.");
  process.exit(1);
}

// Bun expands $ in .env values, even inside quotes.
const hash = await Bun.password.hash(password, "argon2id");
console.log(`MASTER_PASSWORD_HASH=${hash.replaceAll("$", "\\$")}`);
