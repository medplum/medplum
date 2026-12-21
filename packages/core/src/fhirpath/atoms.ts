// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Quantity, ResourceType } from '@medplum/fhirtypes';
import { HTTP_HL7_ORG, LOINC, SNOMED, UCUM } from '../constants';
import type { Atom, AtomContext } from '../fhirlexer/parse';
import { InfixOperatorAtom, PrefixOperatorAtom } from '../fhirlexer/parse';
import type { TypedValue } from '../types';
import { isResource, PropertyType } from '../types';
import { withPath } from '../typeschema/crawler';
import { isResourceType } from '../typeschema/types';
import { addDuration } from './date';
import { functions, getTypeName } from './functions';
import { getCalendarUnit, isCalendarMonthUnit, isSameDimension, parseUcumUnit } from './ucum';
import {
  booleanToTypedValue,
  compareQuantities,
  fhirPathArrayEquals,
  fhirPathArrayEquivalent,
  fhirPathArrayNotEquals,
  fhirPathEquals,
  fhirPathIs,
  fhirPathNot,
  getQuantityUnitKey,
  getTypedPropertyValue,
  isQuantity,
  isSameQuantityUnit,
  removeDuplicates,
  singleton,
  toSingletonBoolean,
  toTypedValue,
} from './utils';

export class FhirPathAtom implements Atom {
  readonly original: string;
  readonly child: Atom;

  constructor(original: string, child: Atom) {
    this.original = original;
    this.child = child;
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    try {
      if (input.length === 1) {
        return this.child.eval({ parent: context, variables: { $this: input[0] } }, input);
      }
      if (input.length > 1) {
        const result: TypedValue[] = [];
        for (const e of input) {
          for (const value of this.child.eval({ parent: context, variables: { $this: e } }, [e])) {
            result.push(value);
          }
        }
        return result;
      }
      return this.child.eval(context, []);
    } catch (error) {
      throw new Error(`FhirPathError on "${this.original}": ${error}`, { cause: error });
    }
  }

  toString(): string {
    return this.child.toString();
  }
}

export class LiteralAtom implements Atom {
  public readonly value: TypedValue;

  constructor(value: TypedValue) {
    this.value = value;
  }

  eval(): TypedValue[] {
    return [this.value];
  }

  toString(): string {
    const value = this.value.value;
    if (typeof value === 'string') {
      return `'${value}'`;
    }
    return value.toString();
  }
}

export class SymbolAtom implements Atom {
  readonly name: string;
  /** Capitalized names may be resource types, e.g. "Patient" in "Patient.name" */
  private readonly capitalized: boolean;

  constructor(name: string) {
    this.name = name;
    const firstChar = name.codePointAt(0) ?? -1;
    this.capitalized = firstChar >= 65 && firstChar <= 90; // 'A' to 'Z'
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    if (this.name === '$this') {
      return input;
    }
    const variableValue = this.getVariable(context);
    if (variableValue) {
      return [variableValue];
    }
    if (this.name.startsWith('%')) {
      const constant = getEnvironmentConstant(this.name);
      if (constant) {
        return [constant];
      }
      throw new Error(`Undefined variable ${this.name}`);
    }
    const result: TypedValue[] = [];
    for (const e of input) {
      const value = this.evalValue(e);
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item.value !== undefined) {
            result.push(item);
          }
        }
      } else if (value?.value !== undefined) {
        result.push(value);
      }
    }
    return result;
  }

  private getVariable(context: AtomContext): TypedValue | undefined {
    const value = context.variables[this.name];
    if (value !== undefined) {
      return value;
    }

    if (context.parent) {
      return this.getVariable(context.parent);
    }

    return undefined;
  }

  private evalValue(
    typedValue: TypedValue & { path?: string }
  ): TypedValue[] | (TypedValue & { path?: string }) | undefined {
    const input = typedValue.value;
    if (!input || typeof input !== 'object') {
      return undefined;
    }

    if (isResource(input, this.name as ResourceType)) {
      // Copy rather than mutate the caller's value, so its paths don't depend on earlier evaluations
      return 'path' in typedValue ? typedValue : { type: typedValue.type, value: input, path: input.resourceType };
    }
    if (this.capitalized && isResourceType(this.name)) {
      // A resource type other than the input's, e.g. "Practitioner" in "Patient.name | Practitioner.name"
      return undefined;
    }
    const propertyValue = getTypedPropertyValue(typedValue, this.name);
    if (propertyValue === undefined) {
      return undefined;
    }
    return withPath(propertyValue, typedValue.path, this.name);
  }

  toString(): string {
    return this.name;
  }
}

/**
 * Returns the value of a FHIR-defined environment variable, such as %loinc or %`vs-administrative-gender`.
 * See: https://hl7.org/fhir/R4/fhirpath.html#vars
 * @param name - The variable name, including the leading "%".
 * @returns The variable value, or undefined if the name is not a FHIR-defined environment variable.
 */
function getEnvironmentConstant(name: string): TypedValue | undefined {
  const unquoted = name.replaceAll('`', '');
  switch (unquoted) {
    case '%sct':
      return toTypedValue(SNOMED);
    case '%loinc':
      return toTypedValue(LOINC);
    case '%ucum':
      return toTypedValue(UCUM);
  }
  if (unquoted.startsWith('%vs-')) {
    return toTypedValue(`${HTTP_HL7_ORG}/fhir/ValueSet/${unquoted.slice(4)}`);
  }
  if (unquoted.startsWith('%ext-')) {
    return toTypedValue(`${HTTP_HL7_ORG}/fhir/StructureDefinition/${unquoted.slice(5)}`);
  }
  return undefined;
}

export class EmptySetAtom implements Atom {
  eval(): [] {
    return [];
  }

  toString(): string {
    return '{}';
  }
}

export class UnaryOperatorAtom extends PrefixOperatorAtom {
  readonly impl: (x: TypedValue[]) => TypedValue[];

  constructor(operator: string, child: Atom, impl: (x: TypedValue[]) => TypedValue[]) {
    super(operator, child);
    this.impl = impl;
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    return this.impl(this.child.eval(context, input));
  }

  toString(): string {
    return this.operator + this.child.toString();
  }
}

export class AsAtom extends InfixOperatorAtom {
  constructor(left: Atom, right: Atom) {
    super('as', left, right);
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    return functions.as(context, this.left.eval(context, input), this.right);
  }
}

export class ArithmeticOperatorAtom extends InfixOperatorAtom {
  readonly impl: (x: number, y: number) => number | boolean;

  constructor(operator: string, left: Atom, right: Atom, impl: (x: number, y: number) => number | boolean) {
    super(operator, left, right);
    this.impl = impl;
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    const leftEvalResult = this.left.eval(context, input);
    const rightEvalResult = this.right.eval(context, input);
    if (leftEvalResult.length < 1 || rightEvalResult.length < 1) {
      return [];
    }

    const leftValue = singleton(leftEvalResult)?.value;
    const rightValue = singleton(rightEvalResult)?.value;

    const leftType = leftEvalResult[0].type;
    const isAddOrSubtract = this.operator === '+' || this.operator === '-';
    if (isAddOrSubtract && leftType === PropertyType.time) {
      throw new Error('Time arithmetic is not supported');
    }
    if (
      isAddOrSubtract &&
      (leftType === PropertyType.date || leftType === PropertyType.dateTime || leftType === PropertyType.instant)
    ) {
      if (!isQuantity(rightValue)) {
        throw new Error('Can only add a time-valued quantity to a date');
      }
      const amount = (rightValue.value as number) * (this.operator === '-' ? -1 : 1);
      return [{ type: leftType, value: addDuration(leftValue.valueOf() as string, amount, rightValue.unit) }];
    }

    if (QUANTITY_OPERATORS.has(this.operator) && (isQuantity(leftValue) || isQuantity(rightValue))) {
      const quantity = this.evalQuantity(leftValue, rightValue);
      return quantity ? [{ type: PropertyType.Quantity, value: quantity }] : [];
    }

    if ((this.operator === 'div' || this.operator === 'mod') && (isQuantity(leftValue) || isQuantity(rightValue))) {
      throw new Error(`Operator ${this.operator} is not defined for quantities`);
    }

    if (isQuantity(leftValue) && isQuantity(rightValue)) {
      // Comparisons convert units; quantities that are not comparable, such as 1 'kg' < 2 'm', are empty
      const comparison = compareQuantities(leftValue, rightValue);
      return comparison === undefined ? [] : booleanToTypedValue(this.impl(comparison, 0) as boolean);
    }

    // A quantity compared with a number compares its value, so Observation.value > 100 works
    const leftNumber = isQuantity(leftValue) ? leftValue.value : leftValue;
    const rightNumber = isQuantity(rightValue) ? rightValue.value : rightValue;
    const result = this.impl(leftNumber, rightNumber);
    if (typeof result === 'boolean') {
      return booleanToTypedValue(result);
    } else if (typeof result === 'number' && !Number.isFinite(result)) {
      // Division by zero
      return [];
    } else {
      return [toTypedValue(result)];
    }
  }

  /**
   * Evaluates +, -, * or / where at least one operand is a quantity.
   * A number is a quantity with unit '1'. Results are empty when the units cannot be combined.
   * @param left - The left operand value.
   * @param right - The right operand value.
   * @returns The resulting quantity, or undefined if the result is empty.
   */
  private evalQuantity(left: any, right: any): Quantity | undefined {
    // A number has unit '1', so it converts to a dimensionless unit (5 '%' + 1 = 105 '%') and otherwise
    // takes the other operand's unit (5 'mg' + 1 = 6 'mg')
    const leftQuantity = toQuantity(left);
    const rightQuantity = toQuantity(right);
    const leftUnit = getQuantityUnitKey(leftQuantity);
    const rightUnit = getQuantityUnitKey(rightQuantity);
    const leftValue = leftQuantity.value as number;
    const rightValue = rightQuantity.value as number;

    if (this.operator === '+' || this.operator === '-') {
      if (isSameQuantityUnit(leftQuantity, rightQuantity)) {
        return this.withUnitOf(leftQuantity, this.impl(leftValue, rightValue));
      }
      const converted = this.addConverted(leftQuantity, rightQuantity);
      if (converted) {
        return converted;
      }
    } else if (this.operator === '/' && isSameQuantityUnit(leftQuantity, rightQuantity)) {
      return this.withUnitOf({ unit: '1' }, this.impl(leftValue, rightValue));
    }

    // A number takes the unit of the other operand, except as a divisor
    if (rightUnit === '1') {
      return this.withUnitOf(leftQuantity, this.impl(leftValue, rightValue));
    }
    if (leftUnit === '1' && this.operator !== '/') {
      return this.withUnitOf(rightQuantity, this.impl(leftValue, rightValue));
    }
    if (this.operator === '*' || this.operator === '/') {
      // Combine the units, such as 'cm' * 'm' = 'cm.m' and 'g' / 'm' = 'g/m'
      if (!isCombinableUnit(leftUnit) || !isCombinableUnit(rightUnit)) {
        return undefined;
      }
      const divisor = /[./]/.test(rightUnit) ? `(${rightUnit})` : rightUnit;
      const unit = this.operator === '*' ? `${leftUnit}.${rightUnit}` : `${leftUnit}/${divisor}`;
      return this.withUnitOf({ unit }, this.impl(leftValue, rightValue));
    }
    return undefined;
  }

  /**
   * Adds or subtracts quantities with different units that convert to each other.
   * The result uses the finer unit: 3 'm' + 3 'cm' = 303 'cm'.
   * @param left - The left quantity.
   * @param right - The right quantity.
   * @returns The resulting quantity, or undefined if the units do not convert.
   */
  private addConverted(left: Quantity, right: Quantity): Quantity | undefined {
    const leftUnit = parseUcumUnit(getQuantityUnitKey(left));
    const rightUnit = parseUcumUnit(getQuantityUnitKey(right));
    if (!leftUnit || !rightUnit || !isSameDimension(leftUnit, rightUnit)) {
      return undefined;
    }
    // On a tie, such as 4 days + 1 'd', prefer the UCUM unit over the calendar keyword
    const useRight =
      rightUnit.factor < leftUnit.factor ||
      (rightUnit.factor === leftUnit.factor && isCalendarKeywordQuantity(left) && !isCalendarKeywordQuantity(right));
    const [target, targetUnit] = useRight ? [right, rightUnit] : [left, leftUnit];
    const value = this.impl(
      ((left.value as number) * leftUnit.factor) / targetUnit.factor,
      ((right.value as number) * rightUnit.factor) / targetUnit.factor
    ) as number;
    // Drop floating point noise from the conversion, such as 1001.0000000000001
    // The result is a System.Quantity, whose unit is the UCUM code (185 '[lb_av]', not 185 'lbs')
    return this.withUnitOf({ unit: target.code ?? target.unit ?? '1' }, Number(value.toPrecision(15)));
  }

  /**
   * Returns a quantity with the given value and the unit of the source quantity.
   * Copies only the unit, not the comparator, id or extensions of the operand.
   * @param source - The quantity whose unit to use.
   * @param value - The value.
   * @returns The quantity, or undefined if the value is not finite (division by zero).
   */
  private withUnitOf(source: Quantity, value: number | boolean): Quantity | undefined {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return undefined;
    }
    const result: Record<string, unknown> = { value };
    for (const key of UNIT_FIELDS) {
      const field = (source as Record<string, unknown>)[key];
      if (field !== undefined) {
        result[key] = field;
      }
    }
    return result;
  }
}

const QUANTITY_OPERATORS = new Set(['+', '-', '*', '/']);
const UNIT_FIELDS = ['unit', 'system', 'code', 'currency'] as const;

function toQuantity(value: unknown): Quantity {
  return isQuantity(value) ? value : { value: toQuantityNumber(value), unit: '1' };
}

// A unit that can be part of a compound unit: a supported UCUM unit other than a calendar year or month
function isCombinableUnit(unit: string): boolean {
  const ucum = parseUcumUnit(unit);
  return !!ucum && !isCalendarMonthUnit(ucum);
}

function isCalendarKeywordQuantity(quantity: Quantity): boolean {
  return getCalendarUnit(quantity.code ?? quantity.unit ?? '') !== undefined;
}

function toQuantityNumber(value: unknown): number {
  const num = (value as object | undefined)?.valueOf();
  if (typeof num !== 'number') {
    throw new TypeError(`Cannot combine a quantity with a ${typeof num}`);
  }
  return num;
}

const EMPTY_STRING: TypedValue = Object.freeze({ type: 'string', value: '' });

export class ConcatAtom extends InfixOperatorAtom {
  constructor(left: Atom, right: Atom) {
    super('&', left, right);
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    const left = singleton(this.left.eval(context, input)) ?? EMPTY_STRING;
    const right = singleton(this.right.eval(context, input)) ?? EMPTY_STRING;

    if (typeof left.value !== 'string') {
      throw new Error(`Expected string operand for &, but got ${left.type}`);
    } else if (typeof right.value !== 'string') {
      throw new Error(`Expected string operand for &, but got ${right.type}`);
    }

    return [{ type: PropertyType.string, value: left.value + right.value }];
  }
}

export class ContainsAtom extends InfixOperatorAtom {
  constructor(left: Atom, right: Atom) {
    super('contains', left, right);
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    const leftValue = this.left.eval(context, input);
    const rightValue = this.right.eval(context, input);
    return booleanToTypedValue(leftValue.some((e) => e.value === rightValue[0].value));
  }
}

export class InAtom extends InfixOperatorAtom {
  constructor(left: Atom, right: Atom) {
    super('in', left, right);
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    const left = singleton(this.left.eval(context, input));
    const right = this.right.eval(context, input);
    if (!left) {
      return [];
    }
    return booleanToTypedValue(right.some((e) => fhirPathEquals(left, e)[0].value));
  }
}

export class DotAtom extends InfixOperatorAtom {
  constructor(left: Atom, right: Atom) {
    super('.', left, right);
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    return this.right.eval(context, this.left.eval(context, input));
  }

  toString(): string {
    return `${this.left.toString()}.${this.right.toString()}`;
  }
}

export class UnionAtom extends InfixOperatorAtom {
  constructor(left: Atom, right: Atom) {
    super('|', left, right);
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    const leftResult = this.left.eval(context, input);
    const rightResult = this.right.eval(context, input);
    return removeDuplicates([...leftResult, ...rightResult]);
  }
}

export class EqualsAtom extends InfixOperatorAtom {
  constructor(left: Atom, right: Atom) {
    super('=', left, right);
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    const leftValue = this.left.eval(context, input);
    const rightValue = this.right.eval(context, input);
    return fhirPathArrayEquals(leftValue, rightValue);
  }
}

export class NotEqualsAtom extends InfixOperatorAtom {
  constructor(left: Atom, right: Atom) {
    super('!=', left, right);
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    const leftValue = this.left.eval(context, input);
    const rightValue = this.right.eval(context, input);
    return fhirPathArrayNotEquals(leftValue, rightValue);
  }
}

export class EquivalentAtom extends InfixOperatorAtom {
  constructor(left: Atom, right: Atom) {
    super('~', left, right);
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    const leftValue = this.left.eval(context, input);
    const rightValue = this.right.eval(context, input);
    return fhirPathArrayEquivalent(leftValue, rightValue);
  }
}

export class NotEquivalentAtom extends InfixOperatorAtom {
  constructor(left: Atom, right: Atom) {
    super('!~', left, right);
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    const leftValue = this.left.eval(context, input);
    const rightValue = this.right.eval(context, input);
    return fhirPathNot(fhirPathArrayEquivalent(leftValue, rightValue));
  }
}

export class IsAtom extends InfixOperatorAtom {
  constructor(left: Atom, right: Atom) {
    super('is', left, right);
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    const leftValue = this.left.eval(context, input);
    if (leftValue.length !== 1) {
      return [];
    }
    const typeName = getTypeName(this.right);
    if (!typeName) {
      return [];
    }
    return booleanToTypedValue(fhirPathIs(leftValue[0], typeName));
  }
}

/**
 * 6.5.1. and
 * Returns true if both operands evaluate to true,
 * false if either operand evaluates to false,
 * and the empty collection otherwise.
 */
export class AndAtom extends InfixOperatorAtom {
  constructor(left: Atom, right: Atom) {
    super('and', left, right);
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    const left = toSingletonBoolean(this.left.eval(context, input));
    const right = toSingletonBoolean(this.right.eval(context, input));
    if (left === true && right === true) {
      return booleanToTypedValue(true);
    }
    if (left === false || right === false) {
      return booleanToTypedValue(false);
    }
    return [];
  }
}

/**
 * 6.5.2. or
 * Returns false if both operands evaluate to false,
 * true if either operand evaluates to true,
 * and empty (`{ }`) otherwise:
 */
export class OrAtom extends InfixOperatorAtom {
  constructor(left: Atom, right: Atom) {
    super('or', left, right);
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    const left = toSingletonBoolean(this.left.eval(context, input));
    const right = toSingletonBoolean(this.right.eval(context, input));
    if (left === false && right === false) {
      return booleanToTypedValue(false);
    } else if (left || right) {
      return booleanToTypedValue(true);
    } else {
      return [];
    }
  }
}

/**
 * 6.5.4. xor
 * Returns true if exactly one of the operands evaluates to true,
 * false if either both operands evaluate to true or both operands evaluate to false,
 * and the empty collection otherwise.
 */
export class XorAtom extends InfixOperatorAtom {
  constructor(left: Atom, right: Atom) {
    super('xor', left, right);
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    const left = toSingletonBoolean(this.left.eval(context, input));
    const right = toSingletonBoolean(this.right.eval(context, input));
    if (left === undefined || right === undefined) {
      return [];
    }
    return booleanToTypedValue(left !== right);
  }
}

/**
 * 6.5.5. implies
 * Returns true if left is true and right is true,
 * true left is false and right true, false or empty
 * true left is empty
 */
export class ImpliesAtom extends InfixOperatorAtom {
  constructor(left: Atom, right: Atom) {
    super('implies', left, right);
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    const left = toSingletonBoolean(this.left.eval(context, input));
    const right = toSingletonBoolean(this.right.eval(context, input));
    if (right === true || left === false) {
      return booleanToTypedValue(true);
    } else if (left === undefined || right === undefined) {
      return [];
    }
    return booleanToTypedValue(false);
  }
}

export class FunctionAtom implements Atom {
  readonly name: string;
  readonly args: Atom[];

  constructor(name: string, args: Atom[]) {
    this.name = name;
    this.args = args;
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    const impl = functions[this.name];
    if (!impl) {
      throw new Error('Unrecognized function: ' + this.name);
    }
    return impl(context, input, ...this.args);
  }

  toString(): string {
    return `${this.name}(${this.args.map((arg) => arg.toString()).join(', ')})`;
  }
}

export class IndexerAtom implements Atom {
  readonly left: Atom;
  readonly expr: Atom;

  constructor(left: Atom, expr: Atom) {
    this.left = left;
    this.expr = expr;
  }

  eval(context: AtomContext, input: TypedValue[]): TypedValue[] {
    const evalResult = this.expr.eval(context, input);
    if (evalResult.length !== 1) {
      return [];
    }
    const index = evalResult[0].value;
    if (typeof index !== 'number') {
      throw new Error(`Invalid indexer expression: should return integer}`);
    }
    const leftResult = this.left.eval(context, input);
    if (!(index in leftResult)) {
      return [];
    }
    return [leftResult[index]];
  }

  toString(): string {
    return `${this.left.toString()}[${this.expr.toString()}]`;
  }
}
