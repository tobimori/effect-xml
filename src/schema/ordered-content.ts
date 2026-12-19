import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";

import type { XmlChild } from "../encoding/element.ts";
import { failIssues } from "./issue.ts";

/** Canonicalizes adjacent text strings into single runs. */
export const canonicalizeOrderedChildren = (
  children: ReadonlyArray<XmlChild>,
): ReadonlyArray<XmlChild> => {
  let output: Array<XmlChild> | undefined;

  for (let index = 1; index < children.length; index++) {
    const previous = children[index - 1]!;
    const child = children[index]!;
    if (Predicate.isString(previous) && Predicate.isString(child)) {
      output = children.slice(0, index);
      break;
    }
  }
  if (output === undefined) return children;

  for (let index = output.length; index < children.length; index++) {
    const child = children[index]!;
    const previous = output[output.length - 1];
    if (Predicate.isString(previous) && Predicate.isString(child)) {
      output[output.length - 1] = previous + child;
    } else {
      output.push(child);
    }
  }
  return output;
};

/** Rejects typed child boundaries that XML parsing cannot recover after serialization. */
export const validateOrderedChildren = <Children extends ReadonlyArray<XmlChild>>(
  children: Children,
  ast: SchemaAST.AST,
  options: SchemaAST.ParseOptions,
) => {
  const issues: Array<SchemaIssue.Issue> = [];
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    let message: string | undefined;
    if (Predicate.isString(child) && child.length === 0) {
      message = "An empty ordered XML Text item has no recoverable parsed representation";
    } else if (index > 0 && Predicate.isString(child) && Predicate.isString(children[index - 1])) {
      message = "Adjacent ordered XML Text items have no recoverable parsed boundary";
    }
    if (message !== undefined) {
      issues.push(
        new SchemaIssue.Pointer([index], new SchemaIssue.InvalidValue({ message }, child, options)),
      );
    }
  }
  return issues.length === 0
    ? Effect.succeed(children)
    : failIssues(ast, issues, children, options);
};

/** Applies the shared canonicalization and validation boundary for ordered collections. */
export const orderedCollection = <
  S extends Schema.Constraint & { readonly Encoded: ReadonlyArray<XmlChild> },
>(
  raw: Schema.Codec<S["Encoded"], S["Encoded"]>,
  target: S,
): Schema.Codec<S["Type"], S["Encoded"], S["DecodingServices"], S["EncodingServices"]> =>
  raw.pipe(
    Schema.decodeTo(
      target,
      SchemaTransformation.transformEffect<S["Encoded"], S["Encoded"]>({
        decode: (children) => Effect.succeed(canonicalizeOrderedChildren(children) as S["Encoded"]),
        encode: (children, options) => validateOrderedChildren(children, raw.ast, options),
      }),
    ),
  );
