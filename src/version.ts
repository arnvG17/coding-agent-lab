import { createRequire } from "node:module";

export const { version, engines } = createRequire(import.meta.url)("../package.json") as {
  version: string;
  engines: { node: string };
};
