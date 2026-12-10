import { fail } from './errors.js';
import ts from 'typescript';
import { loadJavaScript } from './javascript.js';
import type { Json } from './types.js';

const blocked = new Set(['__proto__', 'prototype', 'constructor', 'eval', 'Function',
  'AsyncFunction', 'GeneratorFunction', 'require', 'process', 'global', 'globalThis',
  'module', 'exports', 'Buffer', 'fetch', 'WebAssembly', '__args', '__key', '__result']);
const safeName = (name: string): void => {
  if (blocked.has(name)) fail(`unsafe property or identifier: ${name}`);
};
const maxSize = 1024 * 1024;

/** Validate data expressions and emit JavaScript. */
export function compileEvalSource(params: string[], expression: string): string {
  if (params.some(name => !/^[A-Za-z_$][\w$]*$/.test(name) || blocked.has(name))) fail('invalid parameter');
  if (new Set(params).size !== params.length) fail('duplicate parameter');
  if (expression.length > maxSize) fail('Expression too large');
  const source = ts.createSourceFile('expression.ts', `const result = (${expression});`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const diagnostics = (source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics;
  const statement = source.statements[0];
  if (diagnostics.length || source.statements.length !== 1 || !ts.isVariableStatement(statement)
    || statement.declarationList.declarations.length !== 1) fail('Invalid eval function: parse error or additional statements');
  const initializer = statement.declarationList.declarations[0].initializer;
  if (!initializer) fail('Invalid eval function');
  let nodes = 0;
  function check(node: ts.Node, depth = 0): void {
    if (++nodes > 10000 || depth > 128) fail('Expression complexity exceeded');
    if (ts.isIdentifier(node)) safeName(node.text);
    if (ts.isPropertyAccessExpression(node)) safeName(node.name.text);
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) safeName(node.argumentExpression.text);
    if (ts.isPropertyAssignment(node) && ts.isStringLiteralLike(node.name)) safeName(node.name.text);
    if (ts.isComputedPropertyName(node) && ts.isStringLiteralLike(node.expression)) safeName(node.expression.text);
    if (ts.isNewExpression(node) || ts.isAwaitExpression(node) || ts.isYieldExpression(node)
      || ts.isDeleteExpression(node) || ts.isFunctionExpression(node)
      || ts.isClassExpression(node) || ts.isStatement(node)) fail(`unsupported syntax: ${ts.SyntaxKind[node.kind]}`);
    if (ts.isArrowFunction(node) && (ts.isBlock(node.body) || node.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword))) fail('Arrow callbacks require synchronous expressions');
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) fail('Dynamic import is not allowed');
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) fail('Assignment is not allowed');
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) fail('Mutation is not allowed');
    ts.forEachChild(node, child => check(child, depth + 1));
  }
  check(initializer);
  const transformed = ts.transform(initializer, [context => {
    const visit: ts.Visitor = node => {
      if (ts.isElementAccessExpression(node)) return context.factory.updateElementAccessExpression(node,
        ts.visitNode(node.expression, visit) as ts.Expression,
        context.factory.createCallExpression(context.factory.createIdentifier('__key'), undefined,
          [ts.visitNode(node.argumentExpression, visit) as ts.Expression]));
      if (ts.isComputedPropertyName(node)) return context.factory.updateComputedPropertyName(node,
        context.factory.createCallExpression(context.factory.createIdentifier('__key'), undefined,
          [ts.visitNode(node.expression, visit) as ts.Expression]));
      return ts.visitEachChild(node, visit, context);
    };
    return node => ts.visitNode(node, visit) as ts.Expression;
  }]);
  const printed = ts.createPrinter().printNode(ts.EmitHint.Expression, transformed.transformed[0], source);
  transformed.dispose();
  const output = ts.transpileModule(`const __result = (${printed});`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const javascript = ts.createSourceFile('expression.js', output, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const declaration = javascript.statements.find(ts.isVariableStatement)?.declarationList.declarations[0];
  if (!declaration?.initializer) fail('Expression compilation failed');
  return ts.createPrinter().printNode(ts.EmitHint.Expression, declaration.initializer, javascript);
}

export function compileEvalFn(params: string[], expression: string): (args: Json[]) => Json {
  const javascript = compileEvalSource(params, expression);
  const createRun = loadJavaScript<(key: (value: unknown) => unknown) => (...args: Json[]) => unknown>(
    `export default (__key) => (${params.join(', ')}) => (${javascript});`,
  );
  const run = createRun(key => { safeName(String(key)); return key; });
  return args => {
    if (args.length < params.length) fail(`expected at least ${params.length} arguments`);
    const serialized = JSON.stringify(args.slice(0, params.length));
    if (serialized.length > maxSize) fail('Arguments too large');
    const result = run(...JSON.parse(serialized) as Json[]);
    function validate(value: unknown, depth = 0): void {
      if (depth > 128) fail('Result depth exceeded');
      if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
      if (typeof value === 'number') { if (!Number.isFinite(value)) fail('non-finite result'); return; }
      if (Array.isArray(value)) { value.forEach(item => validate(item, depth + 1)); return; }
      if (typeof value === 'object' && Object.prototype.toString.call(value) === '[object Object]') {
        for (const [key, item] of Object.entries(value)) { safeName(key); validate(item, depth + 1); } return;
      }
      fail('Result is not a JSON value');
    }
    validate(result);
    const json = JSON.stringify(result);
    if (json.length > maxSize) fail('Result too large');
    return JSON.parse(json) as Json;
  };
}
