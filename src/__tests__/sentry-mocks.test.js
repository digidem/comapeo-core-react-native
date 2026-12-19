/**
 * Every name a jest mock of a Sentry package provides must be a value the
 * real package exports. A mock that invents an API (`isInitialized` on
 * `@sentry/react-native`) lets tests pass against behaviour the app can't
 * have. The real packages are ESM that jest doesn't transform, so the
 * export list comes from their type declarations.
 */
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const CHECKED_MODULES = ["@sentry/react-native", "@sentry/core"];
const ROOT = path.resolve(__dirname, "../..");

function mockFactoryObject(factory) {
  if (!ts.isArrowFunction(factory) && !ts.isFunctionExpression(factory)) {
    return undefined;
  }
  let body = factory.body;
  if (ts.isBlock(body)) {
    const ret = body.statements.find(ts.isReturnStatement);
    body = ret?.expression;
  }
  while (body && ts.isParenthesizedExpression(body)) body = body.expression;
  return body && ts.isObjectLiteralExpression(body) ? body : undefined;
}

function propertyNames(objectLiteral) {
  const names = [];
  for (const prop of objectLiteral.properties) {
    if (ts.isSpreadAssignment(prop) || !prop.name) continue;
    const name = prop.name.getText();
    names.push([name]);
    if (
      ts.isPropertyAssignment(prop) &&
      ts.isObjectLiteralExpression(prop.initializer)
    ) {
      for (const nested of propertyNames(prop.initializer)) {
        names.push([name, ...nested]);
      }
    }
  }
  return names;
}

/** `[{ file, module, name: string[] }]` for every Sentry mock in src/__tests__. */
function mockedSentryNames() {
  const out = [];
  const dir = __dirname;
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".js"))) {
    const source = ts.createSourceFile(
      file,
      fs.readFileSync(path.join(dir, file), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        /^jest\.(doMock|mock)$/.test(node.expression.getText()) &&
        node.arguments.length >= 2 &&
        ts.isStringLiteral(node.arguments[0]) &&
        CHECKED_MODULES.includes(node.arguments[0].text)
      ) {
        const object = mockFactoryObject(node.arguments[1]);
        if (object) {
          for (const name of propertyNames(object)) {
            out.push({ file, module: node.arguments[0].text, name });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return out;
}

function realExports() {
  const entry = path.join(ROOT, "src", "__sentry-mocks-probe.ts");
  const options = {
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    noEmit: true,
    skipLibCheck: true,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const text = CHECKED_MODULES.map(
    (m, i) => `import * as m${i} from "${m}"; export { m${i} };`,
  ).join("\n");
  host.getSourceFile = (f, ...rest) =>
    f === entry
      ? ts.createSourceFile(f, text, ts.ScriptTarget.Latest)
      : getSourceFile(f, ...rest);
  host.fileExists = (f) => f === entry || fileExists(f);
  const program = ts.createProgram([entry], options, host);
  const checker = program.getTypeChecker();

  const byModule = new Map();
  for (const spec of CHECKED_MODULES) {
    const resolved = ts.resolveModuleName(spec, entry, options, host)
      .resolvedModule;
    const moduleSymbol = checker.getSymbolAtLocation(
      program.getSourceFile(resolved.resolvedFileName),
    );
    const values = new Map();
    for (const exported of checker.getExportsOfModule(moduleSymbol)) {
      const target =
        exported.flags & ts.SymbolFlags.Alias
          ? checker.getAliasedSymbol(exported)
          : exported;
      if (target.flags & ts.SymbolFlags.Value) {
        values.set(exported.name, checker.getTypeOfSymbol(target));
      }
    }
    byModule.set(spec, values);
  }
  return { checker, byModule };
}

test("Sentry mocks expose only names the real packages export", () => {
  const mocked = mockedSentryNames();
  expect(mocked.length).toBeGreaterThan(0);
  const { checker, byModule } = realExports();

  const exists = (module, [head, ...rest]) => {
    let type = byModule.get(module).get(head);
    for (const part of rest) {
      const prop = type?.getProperty(part);
      if (!prop) return false;
      type = checker.getTypeOfSymbol(prop);
    }
    return type !== undefined;
  };

  const invented = mocked
    .filter(({ module, name }) => !exists(module, name))
    .map(({ file, module, name }) => `${file}: ${module} ${name.join(".")}`);
  expect(invented).toEqual([]);
});
