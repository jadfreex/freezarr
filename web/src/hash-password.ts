// Prints the argon2id hash of a password, for `PASSWORD_HASH`:
//   bun src/hash-password.ts
// The password is typed at the terminal, or comes on the input. Never as an argument, which
// would stay in the history of the shell.

// Without an import or an export the `await` below would not type check.
export {};

/** One line from the terminal, without showing what is typed. */
function askHidden(question: string): Promise<string> {
  const { stdin, stderr } = process;
  stderr.write(question);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let typed = "";
    const done = () => {
      stdin.off("data", read);
      stdin.setRawMode(false);
      stdin.pause();
      stderr.write("\n");
    };
    const read = (chunk: string) => {
      for (const key of chunk) {
        if (key === "\r" || key === "\n") {
          done();
          return resolve(typed);
        }
        // Control-C and Control-D.
        if (key === "\u0003" || key === "\u0004") {
          done();
          return reject(new Error("cancelled"));
        }
        if (key === "\u007f" || key === "\b") typed = typed.slice(0, -1);
        else typed += key;
      }
    };
    stdin.on("data", read);
    stdin.resume();
  });
}

async function readPassword(): Promise<string> {
  if (!process.stdin.isTTY) {
    return (await Bun.stdin.text()).replace(/\r?\n$/, "");
  }
  const first = await askHidden("Password: ");
  if ((await askHidden("Again: ")) !== first) {
    throw new Error("the two are not the same");
  }
  return first;
}

try {
  const password = await readPassword();
  if (password === "") throw new Error("the password is empty");
  console.log(
    await Bun.password.hash(password, { algorithm: "argon2id" as const }),
  );
  console.error(
    "Set it as PASSWORD_HASH. In a Compose .env file the `$` are interpreted:\n" +
      "write it to a file and set PASSWORD_HASH_FILE instead.",
  );
} catch (error) {
  console.error(`hash-password: ${(error as Error).message}`);
  process.exit(1);
}
