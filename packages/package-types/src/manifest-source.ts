// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import ts from 'typescript';
import type { PackageManifest } from './types';
import type { ValidationIssue, ValidationResult } from './validate';

/** The one module a manifest may import a value from. */
const ALLOWED_VALUE_IMPORT = '@medplum/package-types';

/** The one value a manifest may import, read as the identity function. */
const DEFINE_MANIFEST = 'defineManifest';

/**
 * Bound on the size of what one evaluation produces. Each use of a constant is
 * charged the whole size of its value, since constants that repeat each other
 * would otherwise grow the result exponentially from a short source.
 */
const MAX_EVALUATED_SIZE = 100_000;

/** Bound on the source text, checked before it is parsed. */
const MAX_MANIFEST_SOURCE_LENGTH = 1_000_000;

/** Marks a value that could not be read; its issue has already been reported. */
const INVALID = Symbol('invalid');
type Evaluated = unknown;

interface ConstBinding {
  declaration: ts.VariableDeclaration;
  /** Issue code for a non-literal inside this declaration's initializer. */
  code: string;
  state: 'unevaluated' | 'evaluating' | 'evaluated';
  value?: Evaluated;
  size?: number;
}

export interface ManifestSourceResult extends ValidationResult {
  /** The manifest the module declares. Present only when there are no errors. */
  manifest?: PackageManifest;
}

/**
 * Reads the manifest a `manifest.ts` module declares, without executing it.
 *
 * Publishing holds super-admin credentials, so a manifest module is untrusted input:
 * it is parsed, never run, and the exported `manifest` is computed from its syntax.
 * The value may be built from object and array literals (with spreads), strings,
 * template literals, numbers, booleans, `null`, top-level `const`s built the same
 * way, property access on those, and `defineManifest(...)` imported from
 * `@medplum/package-types`. Type-only syntax — `import type`, type aliases,
 * interfaces, `as`, `satisfies` — is ignored. Anything else is reported as an
 * error instead of being evaluated.
 * @param sourceText - The `manifest.ts` source text.
 * @param fileName - The file name used in messages.
 * @returns The issues found, and the manifest when there are no errors.
 */
export function evaluateManifestSource(sourceText: string, fileName = 'manifest.ts'): ManifestSourceResult {
  if (sourceText.length > MAX_MANIFEST_SOURCE_LENGTH) {
    const issue: ValidationIssue = {
      severity: 'error',
      code: 'manifest-too-large',
      message: `${fileName} is ${sourceText.length} characters; a manifest may be at most ${MAX_MANIFEST_SOURCE_LENGTH}.`,
    };
    return { ok: false, issues: [issue] };
  }
  try {
    return new ManifestEvaluator(sourceText, fileName).run();
  } catch (error) {
    // Nesting deep enough to overflow the parser's or the evaluator's stack.
    if (error instanceof RangeError) {
      const issue: ValidationIssue = {
        severity: 'error',
        code: 'manifest-too-complex',
        message: `${fileName} is nested too deeply to read.`,
      };
      return { ok: false, issues: [issue] };
    }
    throw error;
  }
}

/**
 * Checks that a `manifest.ts` module can be read statically: exactly one exported
 * `manifest`, value imports only of `defineManifest` from `@medplum/package-types`,
 * and nothing but literals in its declarations. See {@link evaluateManifestSource}.
 * @param sourceText - The `manifest.ts` source text.
 * @param fileName - The file name used in messages.
 * @returns The validation result with any issues found.
 */
export function validateManifestSource(sourceText: string, fileName = 'manifest.ts'): ValidationResult {
  const { ok, issues } = evaluateManifestSource(sourceText, fileName);
  return { ok, issues };
}

class ManifestEvaluator {
  private readonly issues: ValidationIssue[] = [];
  private readonly sourceFile: ts.SourceFile;
  private readonly bindings = new Map<string, ConstBinding>();
  private readonly defineManifestNames = new Set<string>();
  /** Each way the module exports `manifest`: a declaration, or a name in `export { … }`. */
  private readonly manifestExports: { binding?: ConstBinding; specifier?: ts.ExportSpecifier }[] = [];
  private defaultExport: ts.Expression | undefined;
  private evaluatedSize = 0;

  private readonly sourceText: string;
  private readonly fileName: string;

  constructor(sourceText: string, fileName: string) {
    this.sourceText = sourceText;
    this.fileName = fileName;
    this.sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  }

  run(): ManifestSourceResult {
    if (!this.checkSyntax()) {
      return this.result(undefined);
    }
    for (const statement of this.sourceFile.statements) {
      this.collectStatement(statement);
    }

    // Every declaration has to be a literal, not only the ones the manifest uses, so
    // that a module which reads cleanly here is also inert anywhere else it is loaded.
    for (const binding of this.bindings.values()) {
      this.evaluateBinding(binding);
    }

    let manifest: Evaluated = INVALID;
    if (this.manifestExports.length > 1) {
      this.error('manifest-export-duplicate', 'manifest module must export `manifest` exactly once.');
    } else if (this.manifestExports.length === 1) {
      manifest = this.evaluateManifestExport(this.manifestExports[0]);
    } else if (this.defaultExport) {
      manifest = this.evaluate(this.defaultExport, 'manifest-side-effect');
    } else {
      this.error(
        'manifest-export-missing',
        'manifest module does not export `manifest`; declare `export const manifest`.'
      );
    }
    if (this.defaultExport && this.manifestExports.length > 0) {
      // Not the manifest, but it still has to be a literal.
      this.evaluate(this.defaultExport, 'top-level-side-effect');
    }

    if (manifest !== INVALID && !isPlainObject(manifest)) {
      this.error('manifest-not-object', 'the exported `manifest` must be an object literal.');
    }
    return this.result(manifest);
  }

  private result(manifest: Evaluated): ManifestSourceResult {
    const ok = this.issues.every((issue) => issue.severity !== 'error');
    return ok && isPlainObject(manifest)
      ? { ok, issues: this.issues, manifest: manifest as unknown as PackageManifest }
      : { ok, issues: this.issues };
  }

  // Syntax errors leave placeholder nodes in the tree, so report them and stop.
  private checkSyntax(): boolean {
    const { diagnostics = [] } = ts.transpileModule(this.sourceText, {
      fileName: this.fileName,
      reportDiagnostics: true,
      compilerOptions: { target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext },
    });
    const errors = diagnostics.filter((d) => d.category === ts.DiagnosticCategory.Error);
    for (const diagnostic of errors) {
      const where = diagnostic.start === undefined ? '' : ` at ${this.position(diagnostic.start)}`;
      this.error('syntax-error', `${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}${where}`);
    }
    return errors.length === 0;
  }

  private collectStatement(statement: ts.Statement): void {
    if (ts.isImportDeclaration(statement)) {
      this.collectImport(statement);
    } else if (ts.isVariableStatement(statement)) {
      this.collectVariables(statement);
    } else if (ts.isExportAssignment(statement)) {
      if (statement.isExportEquals) {
        this.reject('disallowed-statement', statement, '`export =` is not allowed; use `export const manifest`.');
      } else {
        this.defaultExport = statement.expression;
      }
    } else if (ts.isExportDeclaration(statement)) {
      this.collectExportDeclaration(statement);
    } else if (
      !ts.isTypeAliasDeclaration(statement) &&
      !ts.isInterfaceDeclaration(statement) &&
      !ts.isEmptyStatement(statement)
    ) {
      this.reject(
        'disallowed-statement',
        statement,
        `disallowed top-level statement (${ts.SyntaxKind[statement.kind]}); manifests must be declarative.`
      );
    }
  }

  private collectImport(statement: ts.ImportDeclaration): void {
    const clause = statement.importClause;
    const moduleText = ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : '';
    // `phaseModifier`, not the deprecated `isTypeOnly`: it also distinguishes
    // `import type` from `import defer`, which is a value import.
    if (clause?.phaseModifier === ts.SyntaxKind.TypeKeyword) {
      return;
    }
    const named = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings : undefined;
    const valueElements = named?.elements.filter((element) => !element.isTypeOnly) ?? [];
    const hasOtherValueBinding = !clause || !!clause.name || (!!clause.namedBindings && !named);
    if (!hasOtherValueBinding && valueElements.length === 0) {
      return;
    }
    if (moduleText !== ALLOWED_VALUE_IMPORT || hasOtherValueBinding) {
      this.reject(
        'non-type-import',
        statement,
        `manifest may only use \`import type\` (or \`import { ${DEFINE_MANIFEST} }\` from "${ALLOWED_VALUE_IMPORT}"); found a value import from "${moduleText}".`
      );
      return;
    }
    for (const element of valueElements) {
      const imported = (element.propertyName ?? element.name).text;
      if (imported === DEFINE_MANIFEST) {
        this.defineManifestNames.add(element.name.text);
      } else {
        this.reject(
          'non-type-import',
          element,
          `only \`${DEFINE_MANIFEST}\` may be imported as a value from "${ALLOWED_VALUE_IMPORT}"; write \`${imported}\` into the manifest instead.`
        );
      }
    }
  }

  private collectVariables(statement: ts.VariableStatement): void {
    const exported = statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    const isConst = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name)) {
        this.reject('disallowed-statement', declaration, 'destructuring declarations are not allowed in a manifest.');
        continue;
      }
      const name = declaration.name.text;
      const isManifest = exported && name === 'manifest';
      if (!isConst) {
        this.reject(
          isManifest ? 'manifest-not-const' : 'disallowed-statement',
          declaration,
          isManifest
            ? 'the exported `manifest` must be declared with `const`.'
            : `\`${name}\` must be declared with \`const\`.`
        );
        continue;
      }
      if (!declaration.initializer) {
        this.reject('disallowed-statement', declaration, `\`${name}\` has no initializer.`);
        continue;
      }
      if (this.bindings.has(name) || this.defineManifestNames.has(name)) {
        this.reject('disallowed-statement', declaration, `\`${name}\` is declared more than once.`);
        continue;
      }
      const binding: ConstBinding = {
        declaration,
        code: isManifest ? 'manifest-side-effect' : 'top-level-side-effect',
        state: 'unevaluated',
      };
      this.bindings.set(name, binding);
      if (isManifest) {
        this.manifestExports.push({ binding });
      }
    }
  }

  private collectExportDeclaration(statement: ts.ExportDeclaration): void {
    if (statement.isTypeOnly) {
      return;
    }
    if (statement.moduleSpecifier) {
      this.reject('non-type-export', statement, 'manifest may not re-export values from another module.');
      return;
    }
    const clause = statement.exportClause;
    if (!clause || !ts.isNamedExports(clause)) {
      return;
    }
    for (const specifier of clause.elements) {
      if (!specifier.isTypeOnly && specifier.name.text === 'manifest') {
        this.manifestExports.push({ specifier });
      }
    }
  }

  // `export { local as manifest }` names a constant, which may be declared after it.
  private evaluateManifestExport(exported: { binding?: ConstBinding; specifier?: ts.ExportSpecifier }): Evaluated {
    if (exported.binding) {
      return this.evaluateBinding(exported.binding);
    }
    const specifier = exported.specifier as ts.ExportSpecifier;
    const local = (specifier.propertyName ?? specifier.name).text;
    const binding = this.bindings.get(local);
    if (!binding) {
      return this.reject('manifest-side-effect', specifier, `\`${local}\` is not a constant declared in this module.`);
    }
    return this.evaluateBinding(binding);
  }

  private evaluateBinding(binding: ConstBinding): Evaluated {
    if (binding.state === 'evaluated') {
      return binding.value;
    }
    if (binding.state === 'evaluating') {
      // Unreachable while references must follow their declaration; kept so a cycle cannot recurse forever.
      this.reject(binding.code, binding.declaration, `\`${binding.declaration.name.getText()}\` refers to itself.`);
      return INVALID;
    }
    binding.state = 'evaluating';
    binding.value = this.evaluate(binding.declaration.initializer, binding.code);
    binding.size = binding.value === INVALID ? 0 : measure(binding.value);
    binding.state = 'evaluated';
    return binding.value;
  }

  // Counts toward the bound on what one evaluation may produce.
  private charge(size: number, node: ts.Node, code: string): boolean {
    const before = this.evaluatedSize;
    this.evaluatedSize += size;
    if (this.evaluatedSize <= MAX_EVALUATED_SIZE) {
      return true;
    }
    if (before <= MAX_EVALUATED_SIZE) {
      this.reject(code, node, `manifest is too large to read (over ${MAX_EVALUATED_SIZE} values).`);
    }
    return false;
  }

  private evaluate(node: ts.Expression | undefined, code: string): Evaluated {
    if (!node || !this.charge(1, node, code)) {
      return INVALID;
    }

    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isNonNullExpression(node)
    ) {
      return this.evaluate(node.expression, code);
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      return node.text;
    }
    if (ts.isNumericLiteral(node)) {
      return Number(node.text);
    }
    if (node.kind === ts.SyntaxKind.TrueKeyword) {
      return true;
    }
    if (node.kind === ts.SyntaxKind.FalseKeyword) {
      return false;
    }
    if (node.kind === ts.SyntaxKind.NullKeyword) {
      return null;
    }
    if (ts.isPrefixUnaryExpression(node)) {
      return this.evaluateSign(node, code);
    }
    if (ts.isTemplateExpression(node)) {
      return this.evaluateTemplate(node, code);
    }
    if (ts.isIdentifier(node)) {
      return this.evaluateIdentifier(node, code);
    }
    if (ts.isObjectLiteralExpression(node)) {
      return this.evaluateObject(node, code);
    }
    if (ts.isArrayLiteralExpression(node)) {
      return this.evaluateArray(node, code);
    }
    if (ts.isCallExpression(node)) {
      return this.evaluateCall(node, code);
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      return this.evaluateAccess(node, code);
    }
    return this.reject(code, node, `${describe(node)} is not a literal. Manifests are read, never executed.`);
  }

  private evaluateSign(node: ts.PrefixUnaryExpression, code: string): Evaluated {
    if (node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.PlusToken) {
      const operand = this.evaluate(node.operand, code);
      if (operand === INVALID) {
        return INVALID;
      }
      if (typeof operand === 'number') {
        return node.operator === ts.SyntaxKind.MinusToken ? -operand : operand;
      }
    }
    return this.reject(code, node, `${describe(node)} is not a literal. Only a sign on a number is allowed.`);
  }

  private evaluateTemplate(node: ts.TemplateExpression, code: string): Evaluated {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      const value = this.evaluate(span.expression, code);
      if (value === INVALID) {
        return INVALID;
      }
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
        return this.reject(
          code,
          span.expression,
          'a template literal may only interpolate strings, numbers and booleans.'
        );
      }
      text += String(value) + span.literal.text;
    }
    return this.charge(measure(text), node, code) ? text : INVALID;
  }

  private evaluateIdentifier(node: ts.Identifier, code: string): Evaluated {
    const binding = this.bindings.get(node.text);
    if (binding) {
      // As in JavaScript, where reading a `const` before its declaration throws.
      if (node.getStart(this.sourceFile) < binding.declaration.end) {
        return this.reject(code, node, `\`${node.text}\` is used before its declaration.`);
      }
      const value = this.evaluateBinding(binding);
      if (value === INVALID || !this.charge(binding.size ?? 0, node, code)) {
        return INVALID;
      }
      // A copy per use, so two places that share a constant do not share an object.
      return structuredClone(value);
    }
    if (node.text === 'undefined') {
      return undefined;
    }
    return this.reject(
      code,
      node,
      `\`${node.text}\` is not a constant declared in this module. Manifests are read, never executed.`
    );
  }

  private evaluateObject(node: ts.ObjectLiteralExpression, code: string): Evaluated {
    const result: Record<string, unknown> = {};
    let valid = true;
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) {
        const spread = this.evaluate(property.expression, code);
        if (spread === INVALID) {
          valid = false;
        } else if (isPlainObject(spread)) {
          Object.assign(result, spread);
        } else {
          valid = this.reject(code, property, 'only an object can be spread into an object.') !== INVALID;
        }
        continue;
      }
      if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) {
        valid = this.reject(code, property, `${describe(property)} is not allowed; use \`key: value\`.`) !== INVALID;
        continue;
      }
      const key = this.propertyKey(property.name, code);
      const value = ts.isPropertyAssignment(property)
        ? this.evaluate(property.initializer, code)
        : this.evaluateIdentifier(property.name, code);
      if (key === INVALID || value === INVALID) {
        valid = false;
        continue;
      }
      result[key] = value;
    }
    return valid ? result : INVALID;
  }

  private propertyKey(name: ts.PropertyName, code: string): string | typeof INVALID {
    let key: Evaluated;
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
      key = name.text;
    } else if (ts.isNoSubstitutionTemplateLiteral(name)) {
      key = name.text;
    } else if (ts.isComputedPropertyName(name)) {
      key = this.evaluate(name.expression, code);
    } else {
      return this.reject(code, name, `${describe(name)} is not allowed as a property name.`);
    }
    if (key === INVALID) {
      return INVALID;
    }
    if (typeof key !== 'string' && typeof key !== 'number') {
      return this.reject(code, name, 'a property name must be a string or number.');
    }
    if (String(key) === '__proto__') {
      return this.reject(code, name, '`__proto__` is not allowed as a property name.');
    }
    return String(key);
  }

  private evaluateArray(node: ts.ArrayLiteralExpression, code: string): Evaluated {
    const result: unknown[] = [];
    let valid = true;
    for (const element of node.elements) {
      if (ts.isOmittedExpression(element)) {
        valid = this.reject(code, node, 'array holes are not allowed.') !== INVALID;
      } else if (ts.isSpreadElement(element)) {
        const spread = this.evaluate(element.expression, code);
        if (Array.isArray(spread)) {
          result.push(...spread);
        } else if (spread !== INVALID) {
          valid = this.reject(code, element, 'only an array can be spread into an array.') !== INVALID;
        } else {
          valid = false;
        }
      } else {
        const value = this.evaluate(element, code);
        valid &&= value !== INVALID;
        result.push(value);
      }
    }
    return valid ? result : INVALID;
  }

  // `defineManifest(x)` is `x`. Matched by import binding, not by name, so a local
  // constant that happens to be called `defineManifest` is never called.
  private evaluateCall(node: ts.CallExpression, code: string): Evaluated {
    const callee = node.expression;
    const isDefineManifest =
      ts.isIdentifier(callee) && this.defineManifestNames.has(callee.text) && !this.bindings.has(callee.text);
    if (
      !isDefineManifest ||
      node.questionDotToken ||
      node.arguments.length !== 1 ||
      ts.isSpreadElement(node.arguments[0])
    ) {
      return this.reject(
        code,
        node,
        `${describe(node)} is not allowed; the only call a manifest may contain is \`${DEFINE_MANIFEST}(…)\` imported from "${ALLOWED_VALUE_IMPORT}".`
      );
    }
    return this.evaluate(node.arguments[0], code);
  }

  private evaluateAccess(node: ts.PropertyAccessExpression | ts.ElementAccessExpression, code: string): Evaluated {
    const target = this.evaluate(node.expression, code);
    if (target === INVALID) {
      return INVALID;
    }
    let key: Evaluated;
    if (ts.isPropertyAccessExpression(node)) {
      if (!ts.isIdentifier(node.name)) {
        return this.reject(code, node, `${describe(node)} is not allowed.`);
      }
      key = node.name.text;
    } else {
      key = this.evaluate(node.argumentExpression, code);
      if (key === INVALID) {
        return INVALID;
      }
    }
    // Own properties of data only: nothing inherited, so no `constructor` or `__proto__`.
    if (
      (typeof key === 'string' || typeof key === 'number') &&
      (isPlainObject(target) || Array.isArray(target)) &&
      Object.hasOwn(target, key)
    ) {
      return (target as Record<string, unknown>)[key];
    }
    return this.reject(code, node, `${describe(node)} does not name a property of a constant in this module.`);
  }

  private reject(code: string, node: ts.Node, message: string): typeof INVALID {
    this.error(code, `${message} (${this.position(node.getStart(this.sourceFile))})`);
    return INVALID;
  }

  private error(code: string, message: string): void {
    this.issues.push({ severity: 'error', code, message });
  }

  private position(offset: number): string {
    const { line, character } = this.sourceFile.getLineAndCharacterOfPosition(offset);
    return `${this.fileName}:${line + 1}:${character + 1}`;
  }
}

// Names the node and quotes the start of its text, for messages.
function describe(node: ts.Node): string {
  const text = node.getText().replace(/\s+/g, ' ');
  return `\`${text.length > 60 ? `${text.slice(0, 57)}...` : text}\``;
}

// How much a value counts toward MAX_EVALUATED_SIZE: one per value, plus string length in hundreds.
function measure(value: unknown): number {
  if (typeof value === 'string') {
    return 1 + Math.floor(value.length / 100);
  }
  if (Array.isArray(value) || isPlainObject(value)) {
    let size = 1;
    for (const child of Object.values(value)) {
      size += measure(child);
    }
    return size;
  }
  return 1;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
