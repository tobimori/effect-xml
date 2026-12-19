import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  elementExpandedName,
  findAttribute,
  formatQualifiedName,
  isNamespaceDeclarationKey,
  isXmlElement,
  isXmlSpaceAttributeKey,
  type XmlChild,
  type XmlElement,
} from "../encoding/element.ts";
import { resolveElementTree } from "../encoding/emit.ts";
import {
  codecNameLabel,
  hasExpandedName,
  resolvedCodecName,
  type ResolvedCodecName,
} from "./codec-name.ts";
import {
  CurrentDecodeState,
  CurrentEncodeState,
  PlacementBindings,
  registerProjectionAlias,
  resolvePlacementName,
  xmlEncodeState,
} from "./context.ts";
import { delegateRequired } from "./delegate.ts";
import { failIssues } from "./issue.ts";
import { encoded, getPlacement, type Encodes } from "./metadata.ts";
import { associateSource } from "./provenance.ts";

const xsiNamespace = "http://www.w3.org/2001/XMLSchema-instance";

const nilAttrName: ResolvedCodecName = {
  localName: "nil",
  namespaceUri: xsiNamespace,
  prefix: "xsi",
};

const issueAt = <Input>(
  message: string,
  input: Input,
  options: SchemaAST.ParseOptions,
  node: XmlElement,
) =>
  Effect.map(CurrentDecodeState, (state) => {
    const issue = new SchemaIssue.InvalidValue({ message }, input, options);
    const location = state?.positions.get(node);
    return location === undefined ? issue : associateSource(issue, { location: () => location });
  });

const checkElementName = (
  element: XmlElement,
  name: ResolvedCodecName | undefined,
  options: SchemaAST.ParseOptions,
) => {
  if (name === undefined) {
    return Effect.flatMap(
      issueAt(
        "A name-less nil XML element must be used as an Xml.Struct field",
        element,
        options,
        element,
      ),
      Effect.fail,
    );
  }
  if (hasExpandedName(elementExpandedName(element), name)) return Effect.succeed(name);
  return Effect.flatMap(
    issueAt(
      `Expected XML element ${JSON.stringify(codecNameLabel(name))}`,
      element,
      options,
      element,
    ),
    Effect.fail,
  );
};

const lexicalNil = (value: string, element: XmlElement, options: SchemaAST.ParseOptions) => {
  if (value === "true" || value === "1") return Effect.succeed(true);
  if (value === "false" || value === "0") return Effect.succeed(false);
  return Effect.flatMap(
    issueAt("xsi:nil must be one of true, 1, false, or 0", value, options, element),
    Effect.fail,
  );
};

const withoutAttributeKey = (element: XmlElement, omittedKey: string) =>
  Effect.map(CurrentDecodeState, (state) => {
    const attributes: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const key of Object.keys(element.attributes)) {
      if (key !== omittedKey) attributes[key] = element.attributes[key]!;
    }
    const projected: XmlElement = { ...element, attributes };
    registerProjectionAlias(state, element, projected);
    return projected;
  });

const nilledContentIssues = (
  element: XmlElement,
  nilKey: string,
  options: SchemaAST.ParseOptions,
  ast: SchemaAST.AST,
) =>
  Effect.flatMap(CurrentDecodeState, (state) => {
    const issues: Array<SchemaIssue.Issue> = [];
    const location = state?.positions.get(element);

    const makeIssue = (message: string, target: XmlChild | string | undefined) => {
      const issue = new SchemaIssue.InvalidValue({ message }, target, options);
      return location === undefined ? issue : associateSource(issue, { location: () => location });
    };

    if (options.onExcessProperty === "error") {
      for (const key of Object.keys(element.attributes)) {
        if (key !== nilKey && !isNamespaceDeclarationKey(key) && !isXmlSpaceAttributeKey(key)) {
          issues.push(
            makeIssue("Unexpected XML attribute on an xsi:nil element", element.attributes[key]),
          );
        }
      }
    }
    for (const child of element.children) {
      issues.push(makeIssue("An xsi:nil element must not contain text or child elements", child));
    }
    return issues.length === 0 ? Effect.void : failIssues(ast, issues, element, options);
  });

/** Adds explicit xsi:nil null semantics to an XML element codec. */
export const Nil = <S extends Encodes<XmlElement>>(
  element: S,
): Schema.Codec<S["Type"] | null, XmlElement, S["DecodingServices"], S["EncodingServices"]> => {
  const placement = getPlacement(element);
  if (placement?.kind !== "element") {
    throw new Error("Xml.Nil requires an XML element codec with retained placement");
  }

  const raw = encoded(isXmlElement, placement);
  const nullable = Schema.NullOr(element);
  const codec = raw.pipe(
    Schema.decodeTo(
      nullable,
      SchemaTransformation.transformEffect({
        decode: (input, options) =>
          Effect.flatMap(PlacementBindings, (scope) => {
            const expectedName =
              resolvedCodecName(placement.name) ?? resolvePlacementName(scope, placement.token);
            return Effect.flatMap(checkElementName(input, expectedName, options), () => {
              const control = findAttribute(input, nilAttrName);
              if (control === undefined) return Effect.succeed(input);
              return Effect.flatMap(lexicalNil(control.value, input, options), (nilled) => {
                if (!nilled) return withoutAttributeKey(input, control.key);
                return Effect.as(nilledContentIssues(input, control.key, options, raw.ast), null);
              });
            });
          }),
        encode: (input, options) => {
          if (input !== null) {
            return Effect.flatMap(CurrentEncodeState, (state) => {
              const meta = state?.elements.get(input);
              const conflictingValue =
                meta !== undefined
                  ? meta.attributes.find(
                      (attr) =>
                        attr.name.localName === "nil" && attr.name.namespaceUri === xsiNamespace,
                    )?.value
                  : findAttribute(input, nilAttrName)?.value;
              return conflictingValue === undefined
                ? Effect.succeed(input)
                : Effect.fail(
                    new SchemaIssue.InvalidValue(
                      {
                        message:
                          "A non-null Xml.Nil value cannot encode an xsi:nil control attribute",
                      },
                      conflictingValue,
                      options,
                    ),
                  );
            });
          }
          return Effect.flatMap(PlacementBindings, (scope) => {
            const name =
              resolvedCodecName(placement.name) ?? resolvePlacementName(scope, placement.token);
            if (name === undefined) {
              return Effect.fail(
                new SchemaIssue.InvalidValue(
                  { message: "A name-less nil XML element must be used as an Xml.Struct field" },
                  input,
                  options,
                ),
              );
            }
            return Effect.map(CurrentEncodeState, (state) => {
              const attributes: Record<string, string> = Object.create(null) as Record<
                string,
                string
              >;
              attributes["xsi:nil"] = "true";
              const output: XmlElement = {
                name: formatQualifiedName(name),
                namespace: name.namespaceUri ?? "",
                localName: name.localName,
                attributes,
                children: [],
              };
              state?.elements.set(output, {
                name,
                attributes: [{ name: nilAttrName, value: "true" }],
              });
              return output;
            });
          });
        },
      }),
    ),
  );

  return delegateRequired(
    codec,
    (effect) => effect,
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
