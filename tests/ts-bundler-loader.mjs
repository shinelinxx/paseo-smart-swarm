import { register } from "node:module";
import { access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const loaderCode = `
import { access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export async function resolve(specifier, context, nextResolve) {
  if (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    !path.extname(specifier) &&
    context.parentURL?.startsWith("file:")
  ) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL));
    const tsCandidate = path.resolve(parentDir, specifier + ".ts");
    if (await exists(tsCandidate)) {
      return nextResolve(pathToFileURL(tsCandidate).href, context);
    }
    const indexTsCandidate = path.resolve(parentDir, specifier, "index.ts");
    if (await exists(indexTsCandidate)) {
      return nextResolve(pathToFileURL(indexTsCandidate).href, context);
    }
  }
  return nextResolve(specifier, context);
}
`;

register(`data:text/javascript,${encodeURIComponent(loaderCode)}`);
