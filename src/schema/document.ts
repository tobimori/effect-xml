import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  decodeDocumentBytes,
  decodeDocumentString,
  validateParseOptions,
  type ParseDocumentOptions,
} from "../encoding/bridge.ts";
import { isXmlElement, type XmlElement } from "../encoding/element.ts";
import {
  emitDocumentBytes,
  emitDocumentString,
  type DeclarationOptions,
  type EmitOptions,
  type NamespaceBindingOption,
} from "../encoding/emit.ts";
import {
  CurrentDecodeState,
  CurrentEncodeState,
  withXmlDecodeState,
  xmlEncodeState,
} from "./context.ts";
import { delegateRequired } from "./delegate.ts";
import { encoded, encodedString, type DocumentRoot } from "./metadata.ts";

export type { DeclarationOptions, NamespaceBindingOption };

export interface DocumentOptions extends ParseDocumentOptions, EmitOptions {
  /** Sort encoded attributes alphabetically by struct key. Defaults to `false` (declaration order). */
  readonly sortKeys?: boolean;
}

const isUint8Array = (
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- This is the Schema.declare Uint8Array boundary.
  input: unknown,
): input is Uint8Array => input instanceof Uint8Array;

const validateDocumentOptions = (
  options: DocumentOptions,
  parseOptions: import("effect/SchemaAST").ParseOptions,
) => {
  const input: unknown = options;
  if (!Predicate.isObject(input)) {
    return Effect.fail(
      new SchemaIssue.InvalidValue(
        { message: "XML document options must be an object" },
        input,
        parseOptions,
      ),
    );
  }
  return validateParseOptions(options, input, parseOptions);
};

/** Maps one typed root element codec to a complete XML 1.0 document string. */
export const Document = <S extends DocumentRoot>(
  root: S,
  options: DocumentOptions = {},
): Schema.Codec<S["Type"], string, S["DecodingServices"], S["EncodingServices"]> => {
  const source = encodedString({ kind: "document" });
  const codec = source.pipe(
    Schema.decodeTo(
      root,
      SchemaTransformation.transformEffect<XmlElement, string>({
        decode: (xml, parseOptions) =>
          Effect.flatMap(CurrentDecodeState, (state) =>
            Effect.map(decodeDocumentString(xml, options, parseOptions), (parsed) => {
              if (state !== undefined) {
                state.positions = parsed.positions;
                state.root = parsed.root;
                state.sourceRoot = parsed.root;
              }
              return parsed.root;
            }),
          ),
        encode: (element, parseOptions) => {
          if (!isXmlElement(element)) {
            return Effect.fail(
              new SchemaIssue.InvalidValue(
                { message: "Expected one encoded XML document root element" },
                element,
                parseOptions,
              ),
            );
          }
          return Effect.flatMap(CurrentEncodeState, (state) =>
            emitDocumentString(element, state, options, parseOptions),
          );
        },
      }),
    ),
  );

  return delegateRequired(
    codec,
    (effect, parseOptions) =>
      withXmlDecodeState(
        Effect.flatMapEager(validateDocumentOptions(options, parseOptions), () => effect),
        true,
      ),
    (effect, parseOptions) =>
      Effect.suspend(() =>
        Effect.flatMapEager(validateDocumentOptions(options, parseOptions), () =>
          Effect.provideService(effect, CurrentEncodeState, xmlEncodeState(options)),
        ),
      ),
  );
};

/** Maps one typed root element codec to complete UTF-8 XML 1.0 bytes. */
export const DocumentBytes = <S extends DocumentRoot>(
  root: S,
  options: DocumentOptions = {},
): Schema.Codec<S["Type"], Uint8Array, S["DecodingServices"], S["EncodingServices"]> => {
  const source = encoded(isUint8Array, { kind: "document" });
  const codec = source.pipe(
    Schema.decodeTo(
      root,
      SchemaTransformation.transformEffect<XmlElement, Uint8Array>({
        decode: (bytes, parseOptions) =>
          Effect.flatMap(CurrentDecodeState, (state) =>
            Effect.map(decodeDocumentBytes(bytes, options, parseOptions), (parsed) => {
              if (state !== undefined) {
                state.positions = parsed.positions;
                state.root = parsed.root;
                state.sourceRoot = parsed.root;
              }
              return parsed.root;
            }),
          ),
        encode: (element, parseOptions) => {
          if (!isXmlElement(element)) {
            return Effect.fail(
              new SchemaIssue.InvalidValue(
                { message: "Expected one encoded XML document root element" },
                element,
                parseOptions,
              ),
            );
          }
          return Effect.flatMap(CurrentEncodeState, (state) =>
            emitDocumentBytes(element, state, options, parseOptions),
          );
        },
      }),
    ),
  );

  return delegateRequired(
    codec,
    (effect, parseOptions) =>
      withXmlDecodeState(
        Effect.flatMapEager(validateDocumentOptions(options, parseOptions), () => effect),
        true,
      ),
    (effect, parseOptions) =>
      Effect.suspend(() =>
        Effect.flatMapEager(validateDocumentOptions(options, parseOptions), () =>
          Effect.provideService(effect, CurrentEncodeState, xmlEncodeState(options)),
        ),
      ),
  );
};
