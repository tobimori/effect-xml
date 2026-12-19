import * as Channel from "effect/Channel";
import * as Effect from "effect/Effect";
import { Xml as EncodingXml } from "effect/encoding";
import * as Predicate from "effect/Predicate";
import * as Pull from "effect/Pull";
import type * as SchemaAST from "effect/SchemaAST";
import * as SchemaIssue from "effect/SchemaIssue";

import { associateSource, type XmlLocation } from "../schema/provenance.ts";
import { declareNamespacesFromAttributes, type XmlElement } from "./element.ts";

export interface ParseDocumentOptions {
  readonly maxTokenSize?: number;
  readonly maxDepth?: number;
  readonly maxElementSize?: number;
}

export interface ParsedDocument {
  readonly root: XmlElement;
  readonly positions: WeakMap<XmlElement, XmlLocation>;
}

interface MutableElement {
  readonly name: string;
  readonly namespace?: string | undefined;
  readonly localName?: string | undefined;
  readonly namespaces?: EncodingXml.Namespaces | undefined;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: Array<XmlElement | string>;
}

const emptyNamespaces: EncodingXml.Namespaces = {
  declarations: Object.create(null) as Record<string, string>,
  parent: undefined,
};

const xmlErrorToIssue = <Input>(
  error: EncodingXml.XmlError,
  input: Input,
  options: SchemaAST.ParseOptions,
) => {
  const issue = new SchemaIssue.InvalidValue({ message: error.message }, input, options);
  if (error.line === undefined || error.column === undefined) return issue;
  const location: XmlLocation = { line: error.line, column: error.column };
  return associateSource(issue, { location: () => location });
};

const isPositiveLimit = (value: number) => Predicate.isNumber(value) && value > 0;

/** Validates numeric XML decode limits before constructing `effect/encoding` channels. */
export const validateParseOptions = <Input>(
  parseOptions: ParseDocumentOptions,
  input: Input,
  schemaOptions: SchemaAST.ParseOptions,
): Effect.Effect<void, SchemaIssue.Issue> => {
  if (parseOptions.maxTokenSize !== undefined && !isPositiveLimit(parseOptions.maxTokenSize)) {
    return Effect.fail(
      new SchemaIssue.InvalidValue(
        { message: `XML maxTokenSize must be positive, got ${parseOptions.maxTokenSize}` },
        input,
        schemaOptions,
      ),
    );
  }
  if (parseOptions.maxDepth !== undefined && !isPositiveLimit(parseOptions.maxDepth)) {
    return Effect.fail(
      new SchemaIssue.InvalidValue(
        { message: `XML maxDepth must be positive, got ${parseOptions.maxDepth}` },
        input,
        schemaOptions,
      ),
    );
  }
  if (parseOptions.maxElementSize !== undefined && !isPositiveLimit(parseOptions.maxElementSize)) {
    return Effect.fail(
      new SchemaIssue.InvalidValue(
        { message: `XML maxElementSize must be positive, got ${parseOptions.maxElementSize}` },
        input,
        schemaOptions,
      ),
    );
  }
  return Effect.void;
};

interface MutableDecodeOptions {
  maxTokenSize?: number;
  maxDepth?: number;
  positions: true;
  namespaces: "strict";
}

const makeDecodeOptions = (options: ParseDocumentOptions): EncodingXml.DecodeOptions => {
  const decodeOptions: MutableDecodeOptions = {
    positions: true,
    namespaces: "strict",
  };
  if (options.maxTokenSize !== undefined) decodeOptions.maxTokenSize = options.maxTokenSize;
  if (options.maxDepth !== undefined) decodeOptions.maxDepth = options.maxDepth;
  return decodeOptions;
};

const foldEventChannel = <Input extends string | Uint8Array>(
  makeChannel: () => Channel.Channel<
    readonly [EncodingXml.Event, ...Array<EncodingXml.Event>],
    EncodingXml.XmlError
  >,
  parseOptions: ParseDocumentOptions,
  input: Input,
  schemaOptions: SchemaAST.ParseOptions,
): Effect.Effect<ParsedDocument, SchemaIssue.Issue> =>
  Effect.flatMapEager(validateParseOptions(parseOptions, input, schemaOptions), () =>
    Effect.catchDefect(
      Effect.scoped(
        Effect.flatMap(
          Effect.suspend(() => Channel.toPull(makeChannel())),
          (pull) => {
            const positions = new WeakMap<XmlElement, XmlLocation>();
            const stack: Array<MutableElement> = [];
            const scopes: Array<EncodingXml.Namespaces | undefined> = [];
            const maxElementSize = parseOptions.maxElementSize;
            let root: XmlElement | undefined;
            let size = 0;

            const processChunk = (
              chunk: ReadonlyArray<EncodingXml.Event>,
            ): SchemaIssue.Issue | undefined => {
              for (const event of chunk) {
                if (Predicate.isTagged(event, "StartElement")) {
                  const parentScope = scopes[scopes.length - 1];
                  const scope = declareNamespacesFromAttributes(parentScope, event.attributes);
                  scopes.push(scope);

                  const element: MutableElement = {
                    name: event.name,
                    namespace: event.namespace,
                    localName: event.localName,
                    namespaces: scope ?? emptyNamespaces,
                    attributes: event.attributes,
                    children: [],
                  };

                  if (event.line !== undefined && event.column !== undefined) {
                    positions.set(element, { line: event.line, column: event.column });
                  }

                  if (maxElementSize !== undefined) {
                    size += event.name.length;
                    for (const key of Object.keys(event.attributes)) {
                      size += key.length + event.attributes[key]!.length;
                    }
                    if (size > maxElementSize) {
                      return new SchemaIssue.InvalidValue(
                        {
                          message: `XML root element exceeds maxElementSize of ${maxElementSize}`,
                        },
                        input,
                        schemaOptions,
                      );
                    }
                  }

                  const parent = stack[stack.length - 1];
                  if (parent !== undefined) {
                    parent.children.push(element);
                  }
                  stack.push(element);
                } else if (Predicate.isTagged(event, "EndElement")) {
                  const closed = stack.pop();
                  scopes.pop();
                  if (stack.length === 0 && closed !== undefined) {
                    root = closed;
                  }
                } else if (Predicate.isTagged(event, "Text")) {
                  const current = stack[stack.length - 1];
                  if (current === undefined || event.text.length === 0) continue;
                  if (maxElementSize !== undefined) {
                    size += event.text.length;
                    if (size > maxElementSize) {
                      return new SchemaIssue.InvalidValue(
                        {
                          message: `XML root element exceeds maxElementSize of ${maxElementSize}`,
                        },
                        input,
                        schemaOptions,
                      );
                    }
                  }
                  const lastIndex = current.children.length - 1;
                  const last = lastIndex >= 0 ? current.children[lastIndex] : undefined;
                  if (Predicate.isString(last)) {
                    current.children[lastIndex] = last + event.text;
                  } else {
                    current.children.push(event.text);
                  }
                }
              }
              return undefined;
            };

            const loop: Effect.Effect<ParsedDocument, SchemaIssue.Issue> = Pull.matchEffect(pull, {
              onSuccess: (chunk) => {
                const limitIssue = processChunk(chunk);
                return limitIssue !== undefined ? Effect.fail(limitIssue) : loop;
              },
              onFailure: (cause) =>
                Effect.flatMap(Effect.failCause(cause), Effect.succeed).pipe(
                  Effect.mapError((error) => xmlErrorToIssue(error, input, schemaOptions)),
                ),
              onDone: () =>
                root === undefined
                  ? Effect.fail(
                      new SchemaIssue.InvalidValue(
                        { message: "Expected one XML root element" },
                        input,
                        schemaOptions,
                      ),
                    )
                  : Effect.succeed({ root, positions }),
            });

            return loop;
          },
        ),
      ),
      (defect) =>
        Effect.fail(
          new SchemaIssue.InvalidValue(
            {
              message:
                defect instanceof globalThis.Error ? defect.message : "Invalid XML decode options",
            },
            input,
            schemaOptions,
          ),
        ),
    ),
  );

/** Decodes an XML 1.0 string into an `EncodingXml.Element` root plus source positions. */
export const decodeDocumentString = (
  source: string,
  parseOptions: ParseDocumentOptions,
  schemaOptions: SchemaAST.ParseOptions,
): Effect.Effect<ParsedDocument, SchemaIssue.Issue> =>
  foldEventChannel(
    () =>
      Channel.fromArray([[source] as const]).pipe(
        Channel.pipeTo(EncodingXml.decodeString(makeDecodeOptions(parseOptions))),
      ),
    parseOptions,
    source,
    schemaOptions,
  );

/** Decodes UTF-8 XML 1.0 bytes into an `EncodingXml.Element` root plus source positions. */
export const decodeDocumentBytes = (
  bytes: Uint8Array,
  parseOptions: ParseDocumentOptions,
  schemaOptions: SchemaAST.ParseOptions,
): Effect.Effect<ParsedDocument, SchemaIssue.Issue> =>
  foldEventChannel(
    () =>
      Channel.fromArray([[bytes] as const]).pipe(
        Channel.pipeTo(EncodingXml.decode(makeDecodeOptions(parseOptions))),
      ),
    parseOptions,
    bytes,
    schemaOptions,
  );
