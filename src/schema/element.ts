import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  elementExpandedName,
  formatQualifiedName,
  isNamespaceDeclarationKey,
  isXmlChild,
  isXmlElement,
  isXmlSpaceAttributeKey,
  type XmlChild,
  type XmlElement,
} from "../encoding/element.ts";
import { resolveElementTree } from "../encoding/emit.ts";
import { isName, type Name } from "../namespace/name.ts";
import {
  codecNameFrom,
  codecNameLabel,
  hasExpandedName,
  type CodecName,
  type ResolvedCodecName,
} from "./codec-name.ts";
import {
  CurrentDecodeState,
  CurrentEncodeState,
  CurrentXmlElementDecodeContext,
  enterXmlElementDecodeContext,
  placementNameEffect,
  xmlEncodeState,
  type DecodeState,
} from "./context.ts";
import { delegateRequired } from "./delegate.ts";
import { failIssues } from "./issue.ts";
import {
  acceptsEncodedUndefined,
  encoded,
  getPlacement,
  isSingleChildPlacement,
  isStructContentPlacement,
  resolveChildPlacements,
  resolveSuspendedPlacement,
  type ElementContent,
  type EncodedAttribute,
  type PlacementToken,
} from "./metadata.ts";
import { canonicalizeOrderedChildren, validateOrderedChildren } from "./ordered-content.ts";
import { guardParsePath } from "./path-guard.ts";
import { associateSource } from "./provenance.ts";
import { scalar, validateXmlCharacters } from "./scalar.ts";

const checkName = (
  element: XmlElement,
  name: ResolvedCodecName | undefined,
  options: SchemaAST.ParseOptions,
) => {
  if (name === undefined) {
    return Effect.fail(
      new SchemaIssue.InvalidValue(
        { message: "A name-less XML element must be used as an Xml.Struct field" },
        element,
        options,
      ),
    );
  }
  if (hasExpandedName(elementExpandedName(element), name)) return Effect.succeed(name);
  return Effect.fail(
    new SchemaIssue.InvalidValue(
      { message: `Expected XML element ${JSON.stringify(codecNameLabel(name))}` },
      element,
      options,
    ),
  );
};

const unexpectedContentIssue = (
  description: string,
  input: XmlChild | string,
  options: SchemaAST.ParseOptions,
  owner: XmlElement,
  state?: DecodeState,
) => {
  const issue = new SchemaIssue.InvalidValue(
    { message: `Unexpected ${description} in XML element content` },
    input,
    options,
  );
  const location = isXmlElement(input)
    ? (state?.positions.get(input) ?? state?.positions.get(owner))
    : state?.positions.get(owner);
  return location === undefined ? issue : associateSource(issue, { location: () => location });
};

const describeChild = (child: XmlChild) =>
  Predicate.isString(child) ? "text" : `XML element ${JSON.stringify(child.name)}`;

interface ElementDecodeIssues {
  readonly issues: Array<SchemaIssue.Issue>;
  input?: unknown;
}

const CurrentElementDecodeIssues = Context.Reference<ElementDecodeIssues | undefined>(
  "effect-xml/schema/CurrentElementDecodeIssues",
  { defaultValue: () => undefined },
);

const deferElementIssues = <Input>(
  ast: SchemaAST.AST,
  issues: ReadonlyArray<SchemaIssue.Issue>,
  input: Input,
  options: SchemaAST.ParseOptions,
) => {
  if (issues.length === 0) return Effect.void;
  return Effect.flatMap(CurrentElementDecodeIssues, (scope) => {
    if (options.errors !== "all" || scope === undefined) {
      return failIssues(ast, issues, input, options);
    }
    scope.issues.push(...issues);
    scope.input = input;
    return Effect.void;
  });
};

const checkOrderedAttributes = (
  element: XmlElement,
  options: SchemaAST.ParseOptions,
  ast: SchemaAST.AST,
  state?: DecodeState,
) => {
  if (options.onExcessProperty !== "error") return Effect.void;
  const issues: Array<SchemaIssue.Issue> = [];
  for (const key of Object.keys(element.attributes)) {
    if (!isNamespaceDeclarationKey(key) && !isXmlSpaceAttributeKey(key)) {
      issues.push(
        unexpectedContentIssue(
          `XML attribute ${JSON.stringify(key)}`,
          element.attributes[key]!,
          options,
          element,
          state,
        ),
      );
    }
  }
  return deferElementIssues(ast, issues, element, options);
};

const decodeSimpleTextValue = (
  element: XmlElement,
  options: SchemaAST.ParseOptions,
  ast: SchemaAST.AST,
  state?: DecodeState,
) => {
  let value = "";
  const issues: Array<SchemaIssue.Issue> = [];
  if (options.onExcessProperty === "error") {
    for (const key of Object.keys(element.attributes)) {
      if (!isNamespaceDeclarationKey(key) && !isXmlSpaceAttributeKey(key)) {
        issues.push(
          unexpectedContentIssue(
            `XML attribute ${JSON.stringify(key)}`,
            element.attributes[key]!,
            options,
            element,
            state,
          ),
        );
      }
    }
  }
  for (const child of element.children) {
    if (Predicate.isString(child)) value += child;
    else {
      issues.push(
        new SchemaIssue.InvalidValue(
          { message: "Expected simple XML character content" },
          element,
          options,
        ),
      );
    }
  }
  return issues.length > 0 ? failIssues(ast, issues, element, options) : Effect.succeed(value);
};

const registerOrderedChildren = (
  state: DecodeState | undefined,
  element: XmlElement,
  children: ReadonlyArray<XmlChild>,
) => {
  if (state === undefined) return;
  const projected = new Map<PropertyKey, XmlChild>();
  for (let index = 0; index < children.length; index++) {
    projected.set(index, children[index]!);
  }
  state.projections.set(element, projected);
};

interface EncodedElementParts {
  readonly attributes: ReadonlyArray<EncodedAttribute>;
  readonly children: ReadonlyArray<XmlChild>;
}

const makeElementCodec = <S extends Schema.Constraint>(
  explicitName: CodecName,
  target: S,
  decodeContent: (
    element: XmlElement,
    options: SchemaAST.ParseOptions,
    ast: SchemaAST.AST,
    state: DecodeState | undefined,
  ) => Effect.Effect<S["Encoded"], SchemaIssue.Issue>,
  encodeContent: (
    encodedValue: S["Encoded"],
    options: SchemaAST.ParseOptions,
  ) => Effect.Effect<EncodedElementParts, SchemaIssue.Issue>,
): Schema.Codec<S["Type"], XmlElement, S["DecodingServices"], S["EncodingServices"]> => {
  const token: PlacementToken = {};
  const nameEffect = placementNameEffect(explicitName, token);
  const raw = encoded(isXmlElement, {
    kind: "element",
    name: explicitName,
    token,
  });

  const codec = raw.pipe(
    Schema.decodeTo(
      target,
      SchemaTransformation.transformEffect({
        decode: (element, options) =>
          Effect.flatMapEager(nameEffect, (name) =>
            Effect.flatMapEager(checkName(element, name, options), () =>
              Effect.flatMap(CurrentDecodeState, (state) =>
                decodeContent(element, options, raw.ast, state),
              ),
            ),
          ),
        encode: (value, options) =>
          Effect.flatMapEager(nameEffect, (name) =>
            name === undefined
              ? Effect.fail(
                  new SchemaIssue.InvalidValue(
                    { message: "A name-less XML element must be used as an Xml.Struct field" },
                    value,
                    options,
                  ),
                )
              : Effect.flatMap(encodeContent(value, options), ({ attributes, children }) =>
                  Effect.map(CurrentEncodeState, (state) => {
                    const attrRecord: Record<string, string> = Object.create(null) as Record<
                      string,
                      string
                    >;
                    for (const attr of attributes) {
                      attrRecord[formatQualifiedName(attr.name)] = attr.value;
                    }
                    const element: XmlElement = {
                      name: formatQualifiedName(name),
                      namespace: name.namespaceUri ?? "",
                      localName: name.localName,
                      attributes: attrRecord,
                      children,
                    };
                    state?.elements.set(element, { name, attributes });
                    return element;
                  }),
                ),
          ),
      }),
    ),
  );

  return delegateRequired(
    codec,
    (effect, options, input) => {
      const scope: ElementDecodeIssues = { issues: [] };
      const scoped = Effect.provideService(effect, CurrentElementDecodeIssues, scope);
      const accumulated = Effect.matchEffect(scoped, {
        onFailure: (contentIssue) => {
          if (scope.issues.length === 0) return Effect.fail(contentIssue);
          const issues: [SchemaIssue.Issue, ...Array<SchemaIssue.Issue>] = [
            scope.issues[0]!,
            ...scope.issues.slice(1),
            contentIssue,
          ];
          return Effect.fail(new SchemaIssue.Composite(raw.ast, issues, scope.input, options));
        },
        onSuccess: (value) =>
          scope.issues.length === 0
            ? Effect.succeed(value)
            : failIssues(raw.ast, scope.issues, scope.input, options),
      });
      return guardParsePath(
        input,
        Effect.flatMap(CurrentDecodeState, (state) => {
          const activeState: DecodeState = state ?? {
            positions: new WeakMap(),
            projections: new WeakMap(),
          };
          const contextual = Effect.flatMap(CurrentXmlElementDecodeContext, (parent) =>
            isXmlElement(input)
              ? Effect.provideService(
                  accumulated,
                  CurrentXmlElementDecodeContext,
                  enterXmlElementDecodeContext(input, parent),
                )
              : accumulated,
          );
          return state === undefined
            ? Effect.provideService(contextual, CurrentDecodeState, activeState)
            : contextual;
        }),
        options,
      );
    },
    (effect, options) =>
      Effect.flatMap(CurrentEncodeState, (existing) => {
        if (existing !== undefined) return effect;
        const standaloneState = xmlEncodeState({});
        return Effect.flatMap(
          Effect.provideService(effect, CurrentEncodeState, standaloneState),
          (encodedValue) =>
            isXmlElement(encodedValue)
              ? (resolveElementTree(encodedValue, standaloneState, {}, options) as Effect.Effect<
                  typeof encodedValue,
                  SchemaIssue.Issue
                >)
              : Effect.succeed(encodedValue),
        );
      }),
  );
};

export type ElementContentInput<S extends Schema.Constraint> = S;

/** Wraps scalar or structured content in a named XML element. */
export function Element<S extends Schema.Constraint>(
  content: ElementContentInput<S>,
): Schema.Codec<S["Type"], XmlElement, S["DecodingServices"], S["EncodingServices"]>;
export function Element<S extends Schema.Constraint>(
  name: string | Name,
  content: ElementContentInput<S>,
): Schema.Codec<S["Type"], XmlElement, S["DecodingServices"], S["EncodingServices"]>;
export function Element<S extends Schema.Constraint>(
  nameOrContent: string | Name | S,
  maybeContent?: S,
): Schema.Codec<S["Type"], XmlElement, S["DecodingServices"], S["EncodingServices"]> {
  return makeElement({}, nameOrContent, maybeContent);
}

/** @internal Builds a namespace-factory element without changing the public constructor. */
export const elementWithNameDefaults = <S extends Schema.Constraint>(
  defaults: CodecName,
  nameOrContent: string | S,
  maybeContent?: S,
): Schema.Codec<S["Type"], XmlElement, S["DecodingServices"], S["EncodingServices"]> =>
  makeElement(defaults, nameOrContent, maybeContent);

const makeElement = <S extends Schema.Constraint>(
  defaults: CodecName,
  nameOrContent: string | Name | S,
  maybeContent?: S,
): Schema.Codec<S["Type"], XmlElement, S["DecodingServices"], S["EncodingServices"]> => {
  const named = Predicate.isString(nameOrContent) || isName(nameOrContent);
  const explicitName = codecNameFrom(named ? nameOrContent : undefined, defaults);
  const content = named ? maybeContent! : nameOrContent;
  const placement = getPlacement(content);

  if (placement !== undefined && isStructContentPlacement(placement)) {
    return makeElementCodec(
      explicitName,
      content,
      (element) =>
        Effect.succeed({
          element,
          attributes: [],
          children: element.children,
        } as S["Encoded"] & ElementContent),
      (value) => {
        const fields = value as S["Encoded"] & ElementContent;
        return Effect.succeed({ attributes: fields.attributes, children: fields.children });
      },
    );
  }

  if (placement?.kind === "array" || placement?.kind === "tuple") {
    return makeElementCodec(
      explicitName,
      content,
      (element, options, ast, state) => {
        const children = canonicalizeOrderedChildren(element.children);
        if (placement.kind === "array" && options.onExcessProperty === "error") {
          const resolved = resolveChildPlacements(placement.item, true);
          if (
            resolved.complete &&
            resolved.placements.every((childPlacement) => childPlacement.kind === "element")
          ) {
            const issues = children
              .filter((child) => !isXmlElement(child))
              .map((child) =>
                unexpectedContentIssue(describeChild(child), child, options, element, state),
              );
            return Effect.flatMapEager(
              Effect.flatMapEager(checkOrderedAttributes(element, options, ast, state), () =>
                deferElementIssues(ast, issues, element, options),
              ),
              () => {
                registerOrderedChildren(state, element, children);
                return Effect.succeed(children as S["Encoded"]);
              },
            );
          }
        }
        return Effect.flatMapEager(checkOrderedAttributes(element, options, ast, state), () => {
          registerOrderedChildren(state, element, children);
          return Effect.succeed(children as S["Encoded"]);
        });
      },
      (value, options) => {
        if (!globalThis.Array.isArray(value) || !value.every(isXmlChild)) {
          return Effect.fail(
            new SchemaIssue.InvalidValue(
              { message: "Expected an encoded ordered XML child sequence" },
              value,
              options,
            ),
          );
        }
        return Effect.mapEager(
          validateOrderedChildren(value, content.ast, options),
          (children) => ({
            attributes: [],
            children,
          }),
        );
      },
    );
  }

  if (placement?.kind === "text") {
    return makeElementCodec(
      explicitName,
      content,
      (element, options, ast, state) =>
        decodeSimpleTextValue(element, options, ast, state) as Effect.Effect<
          S["Encoded"],
          SchemaIssue.Issue
        >,
      (value, options) => {
        if (!Predicate.isString(value)) {
          return Effect.fail(
            new SchemaIssue.InvalidValue(
              { message: "Expected encoded simple XML text content" },
              value,
              options,
            ),
          );
        }
        return Effect.succeed({
          attributes: [],
          children: value === "" ? [] : [value],
        });
      },
    );
  }

  if (placement !== undefined && isSingleChildPlacement(placement)) {
    const optional = acceptsEncodedUndefined(content);
    return makeElementCodec(
      explicitName,
      content,
      (element, options, ast, state) => {
        if (resolveSuspendedPlacement(placement)?.kind === "text") {
          return decodeSimpleTextValue(element, options, ast, state) as Effect.Effect<
            S["Encoded"],
            SchemaIssue.Issue
          >;
        }
        return Effect.flatMapEager(checkOrderedAttributes(element, options, ast, state), () => {
          const children = canonicalizeOrderedChildren(element.children);
          registerOrderedChildren(state, element, children);
          if (children.length === 0 && optional) {
            return Effect.succeed(undefined as S["Encoded"]);
          }
          if (children.length !== 1) {
            return Effect.fail(
              new SchemaIssue.InvalidValue(
                { message: "Expected exactly one ordered XML child" },
                children,
                options,
              ),
            );
          }
          return Effect.succeed(children[0]! as S["Encoded"]);
        });
      },
      (value, options) => {
        if (resolveSuspendedPlacement(placement)?.kind === "text" && Predicate.isString(value)) {
          return Effect.succeed({
            attributes: [],
            children: value === "" ? [] : [value],
          });
        }
        if (value === undefined && optional) {
          return Effect.succeed({ attributes: [], children: [] });
        }
        if (!isXmlChild(value)) {
          return Effect.fail(
            new SchemaIssue.InvalidValue(
              { message: "Expected one encoded ordered XML child" },
              value,
              options,
            ),
          );
        }
        return Effect.mapEager(
          validateOrderedChildren([value], content.ast, options),
          (children) => ({
            attributes: [],
            children,
          }),
        );
      },
    );
  }

  if (placement !== undefined) {
    throw new Error(`Xml.Element cannot use XML ${placement.kind} placement as content`);
  }

  const text = scalar(content);
  return makeElementCodec(explicitName, text, decodeSimpleTextValue, (value, options) =>
    Effect.map(validateXmlCharacters(value, "XML character data", options), (valid) => ({
      attributes: [],
      children: valid === "" ? [] : [valid],
    })),
  );
};
