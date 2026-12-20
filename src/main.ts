import { run } from "./cli.ts";

run(process.argv.slice(2), { out: (s) => console.log(s), err: (s) => console.error(s) }).then((code) => {
  if (code !== 0) process.exit(code);
});
