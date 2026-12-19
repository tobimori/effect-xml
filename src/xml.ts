/** Effect Schema codecs for XML, backed by `effect/encoding`. */

export { optional, optionalKey } from "effect/Schema";

export { Name, isName } from "./namespace/name.ts";
export { Namespace } from "./namespace/namespace.ts";

export { Array } from "./schema/array.ts";
export { Attribute } from "./schema/attribute.ts";
export {
  Document,
  DocumentBytes,
  type DeclarationOptions,
  type DocumentOptions,
  type NamespaceBindingOption,
} from "./schema/document.ts";
export { Element } from "./schema/element.ts";
export { formatError } from "./schema/format-error.ts";
export { Nil } from "./schema/nil.ts";
export { Struct, type StructOptions } from "./schema/struct.ts";
export { suspend, type Suspend } from "./schema/suspend.ts";
export { Text } from "./schema/text.ts";
export { Tuple } from "./schema/tuple.ts";
export { Union } from "./schema/union.ts";
