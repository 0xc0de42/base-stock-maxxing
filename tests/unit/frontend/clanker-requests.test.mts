import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const host = /clanker\.world/i;
/** The one name the address of a token's page may have. Its uses are held to the same rule as the address itself. */
const pageName = "CLANKER_TOKEN_PAGE_URL";
const pageUrl = "https://www.clanker.world/clanker/";
const pageFile = path.normalize("frontend/src/config/constants.ts");

/** A page may offer the visitor a link. Any other use of the address could become a request. */
function isLink(text: ts.Node): boolean {
  const { parent } = text;
  if (ts.isPropertyAssignment(parent) || ts.isJsxAttribute(parent)) return parent.name.getText() === "href";
  if (ts.isJsxExpression(parent)) return isLink(parent);
  return ts.isCallExpression(parent) && parent.arguments[0] === text && parent.expression.getText() === "window.open";
}

/** The declaration of the page's name, with exactly the page's address, in the constants file. */
function declaresPage(file: string, node: ts.Node): boolean {
  return path.normalize(file) === pageFile && ts.isVariableDeclaration(node) && node.name.getText() === pageName &&
    !!node.initializer && ts.isStringLiteral(node.initializer) && node.initializer.text === pageUrl;
}

/** A use of the page's name that can't become a request: a plain import, or a link. Another name would hide its uses. */
function allowedPageUse(name: ts.Identifier): boolean {
  const { parent } = name;
  if (ts.isImportSpecifier(parent)) return !parent.propertyName;
  return isLink(ts.isTemplateSpan(parent) ? parent.parent : name);
}

/** Code that names clanker.world, or the constant that holds it, other than as a link. Comments are not code. */
function clankerAddresses(file: string, code: string): string[] {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const report = (node: ts.Node) =>
    found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
  const visit = (node: ts.Node): void => {
    if (declaresPage(file, node)) return;
    if (ts.isIdentifier(node) && node.text === pageName && !allowedPageUse(node)) report(node);
    const whole = ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || ts.isJsxText(node) ||
      ts.isRegularExpressionLiteral(node);
    if (!whole) {
      ts.forEachChild(node, visit);
      return;
    }
    const named = ts.isStringLiteralLike(node) && node.text === pageName;
    if (named || (host.test(node.getText()) && !isLink(node))) report(node);
    // A link's interpolated values are still code.
    if (ts.isTemplateExpression(node)) node.templateSpans.forEach(span => visit(span.expression));
  };
  visit(source);
  return found;
}

test("only links name clanker.world in frontend runtime code and the packages it bundles", () => {
  const files = ["frontend/app", "frontend/src", "packages"].flatMap(directory =>
    readdirSync(path.join(root, directory), { recursive: true, encoding: "utf8" })
      .filter(file => /\.(?:[cm]?[jt]sx?|json)$/.test(file) && !file.split(path.sep).includes("node_modules"))
      .map(file => path.join(directory, file)));
  for (const known of ["frontend/app/page.tsx", "frontend/src/fusion/live/venues/clanker-launch-hints.ts"])
    assert(files.includes(path.normalize(known)), `${known} was not scanned`);
  assert.deepEqual(files.flatMap(file => clankerAddresses(file, readFileSync(path.join(root, file), "utf8"))), [],
    "Only the backend may request Clanker. Read tokens through /api/v1.");
});

test("the scan tells a request from a link, on either side of the frontend", () => {
  for (const request of [
    'fetch("https://www.clanker.world/api/tokens")',
    "fetch(`https://www.clanker.world/api/tokens?q=${token}`)",
    'const API = "https://www.clanker.world";',
    'const url = new URL("/api/tokens", "https://CLANKER.world");',
    'const settings = { origin: "https://clanker.world" };',
    'window.open(link, "https://clanker.world")',
    '<a href={`https://x.example/${await fetch("https://clanker.world")}`} />',
    '<img src="https://www.clanker.world/logo.png" />',
  ]) assert.deepEqual(clankerAddresses("sample.tsx", request), ["sample.tsx:1"], request);
  for (const link of [
    '<a href="https://www.clanker.world/clanker/0x1">Open</a>',
    "<a href={`https://www.clanker.world/clanker/${token}`}>Open</a>",
    "const target = { href: `https://www.clanker.world/clanker/${token}` };",
    'window.open(`https://www.clanker.world/clanker/${token}`, "_blank", "noopener,noreferrer");',
    "// Topics from https://www.clanker.world/api/metadata/factories.",
  ]) assert.deepEqual(clankerAddresses("sample.tsx", link), [], link);
});

test("the scan follows the constant that holds the address of Clanker's token page", () => {
  for (const request of [
    "fetch(CLANKER_TOKEN_PAGE_URL)",
    "fetch(`${CLANKER_TOKEN_PAGE_URL}${token}`)",
    "const page = `${CLANKER_TOKEN_PAGE_URL}${token}`;",
    "const page = CLANKER_TOKEN_PAGE_URL;",
    "const settings = { CLANKER_TOKEN_PAGE_URL };",
    "fetch(constants.CLANKER_TOKEN_PAGE_URL)",
    'fetch(constants["CLANKER_TOKEN_PAGE_URL"])',
    'import { CLANKER_TOKEN_PAGE_URL as page } from "../../config/constants";',
    'export { CLANKER_TOKEN_PAGE_URL } from "../../config/constants";',
    "<a href={`https://x.example/${await fetch(CLANKER_TOKEN_PAGE_URL)}`} />",
  ]) assert.deepEqual(clankerAddresses("sample.tsx", request), ["sample.tsx:1"], request);
  for (const link of [
    'import { CLANKER_TOKEN_PAGE_URL } from "../../config/constants";',
    "<a href={`${CLANKER_TOKEN_PAGE_URL}${token}`}>Open</a>",
    "const target = { href: `${CLANKER_TOKEN_PAGE_URL}${token}` };",
    'window.open(`${CLANKER_TOKEN_PAGE_URL}${token}`, "_blank", "noopener,noreferrer");',
  ]) assert.deepEqual(clankerAddresses("sample.tsx", link), [], link);

  const declaration = `export const CLANKER_TOKEN_PAGE_URL = "${pageUrl}";`;
  assert.deepEqual(clankerAddresses(pageFile, declaration), []);
  assert.notDeepEqual(clankerAddresses("sample.tsx", declaration), [], "declared in another file");
  for (const other of [
    'export const CLANKER_TOKEN_PAGE_URL = "https://www.clanker.world/api/tokens";',
    `export const CLANKER_API_URL = "${pageUrl}";`,
  ]) assert.notDeepEqual(clankerAddresses(pageFile, other), [], other);
});
