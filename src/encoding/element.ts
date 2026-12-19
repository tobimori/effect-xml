import type { Xml as EncodingXml } from "effect/encoding";
import * as Predicate from "effect/Predicate";

import { xmlNamespace } from "../namespace/validation.ts";
import type { ResolvedCodecName } from "../schema/codec-name.ts";

export type XmlElement = EncodingXml.Element;
export type XmlChild = EncodingXml.Element | string;

/** Runtime guard for `effect/encoding` Xml.Element values. */
export const isXmlElement = (
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- This is the Schema.declare element boundary.
  input: unknown,
): input is XmlElement =>
  Predicate.isObject(input) &&
  Predicate.hasProperty(input, "name") &&
  Predicate.isString(input.name) &&
  Predicate.hasProperty(input, "attributes") &&
  Predicate.isObject(input.attributes) &&
  Predicate.hasProperty(input, "children") &&
  globalThis.Array.isArray(input.children);

/** Runtime guard for `effect/encoding` Xml child values (`Element | string`). */
export const isXmlChild = (
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- This is the Schema.declare child boundary.
  input: unknown,
): input is XmlChild => Predicate.isString(input) || isXmlElement(input);

/** Returns whether an attribute key is an XML namespace declaration (`xmlns` or `xmlns:*`). */
export const isNamespaceDeclarationKey = (key: string) =>
  key === "xmlns" || key.startsWith("xmlns:");

/** Returns whether an attribute key is the reserved `xml:space` control attribute. */
export const isXmlSpaceAttributeKey = (key: string) => key === "xml:space";

/** Extracts local `xmlns` / `xmlns:*` declarations from an element's attributes into a scope frame. */
export const declareNamespacesFromAttributes = (
  parent: EncodingXml.Namespaces | undefined,
  attributes: Readonly<Record<string, string>>,
): EncodingXml.Namespaces | undefined => {
  let declarations: Record<string, string> | undefined;
  for (const key of Object.keys(attributes)) {
    if (!isNamespaceDeclarationKey(key)) continue;
    declarations ??= Object.create(null) as Record<string, string>;
    const prefix = key === "xmlns" ? "" : key.slice(6);
    declarations[prefix] = attributes[key]!;
  }
  return declarations === undefined ? parent : { declarations, parent };
};

/** Looks up a prefix in an `effect/encoding` `Namespaces` scope chain. */
export const lookupNamespaceUri = (
  namespaces: EncodingXml.Namespaces | undefined,
  prefix: string,
): string | undefined => {
  if (prefix === "xml") return xmlNamespace;
  for (let scope = namespaces; scope !== undefined; scope = scope.parent) {
    if (Object.hasOwn(scope.declarations, prefix)) {
      const uri = scope.declarations[prefix];
      return uri === "" ? undefined : uri;
    }
  }
  return undefined;
};

/** Returns effective namespaces for an element, respecting explicit `xmlns` attributes on raw nodes. */
export const effectiveNamespaces = (element: XmlElement): EncodingXml.Namespaces | undefined =>
  element.namespaces ?? declareNamespacesFromAttributes(undefined, element.attributes);

export interface ExpandedElementName {
  readonly localName: string;
  readonly namespaceUri?: string;
}

/** Returns the expanded localName and optional namespaceUri of an `EncodingXml.Element`. */
export const elementExpandedName = (element: XmlElement): ExpandedElementName => {
  if (element.localName !== undefined) {
    return element.namespace !== undefined && element.namespace.length > 0
      ? { localName: element.localName, namespaceUri: element.namespace }
      : { localName: element.localName };
  }
  const namespaces = effectiveNamespaces(element);
  const colon = element.name.indexOf(":");
  if (colon > 0) {
    const prefix = element.name.slice(0, colon);
    const localName = element.name.slice(colon + 1);
    const uri = lookupNamespaceUri(namespaces, prefix);
    return uri === undefined ? { localName: element.name } : { localName, namespaceUri: uri };
  }
  const defaultUri = lookupNamespaceUri(namespaces, "");
  return defaultUri === undefined
    ? { localName: element.name }
    : { localName: element.name, namespaceUri: defaultUri };
};

export interface MatchedAttribute {
  readonly key: string;
  readonly value: string;
}

/** Builds an expanded-name index for prefixed attributes on `element` in one pass. */
export const indexNamespacedAttributes = (
  element: XmlElement,
): ReadonlyMap<string, MatchedAttribute> => {
  const index = new Map<string, MatchedAttribute>();
  const namespaces = effectiveNamespaces(element);
  const attributes = element.attributes;
  for (const key of Object.keys(attributes)) {
    if (isNamespaceDeclarationKey(key)) continue;
    const colon = key.indexOf(":");
    if (colon <= 0) continue;
    const prefix = key.slice(0, colon);
    const uri = lookupNamespaceUri(namespaces, prefix);
    if (uri === undefined) continue;
    const localName = key.slice(colon + 1);
    index.set(`${uri}\0${localName}`, { key, value: attributes[key]! });
  }
  return index;
};

/** Finds an attribute on `element` by expanded name (`namespaceUri` + `localName`). */
export const findAttribute = (
  element: XmlElement,
  expected: ResolvedCodecName,
  namespacedIndex?: ReadonlyMap<string, MatchedAttribute>,
): MatchedAttribute | undefined => {
  const attributes = element.attributes;
  if (expected.namespaceUri === undefined) {
    const key = expected.localName;
    if (key === "xmlns" || key.includes(":")) return undefined;
    if (!Object.hasOwn(attributes, key)) return undefined;
    return { key, value: attributes[key]! };
  }

  if (namespacedIndex !== undefined) {
    return namespacedIndex.get(`${expected.namespaceUri}\0${expected.localName}`);
  }

  const namespaces = effectiveNamespaces(element);
  for (const key of Object.keys(attributes)) {
    if (isNamespaceDeclarationKey(key)) continue;
    const colon = key.indexOf(":");
    if (colon <= 0) continue;
    if (key.slice(colon + 1) !== expected.localName) continue;
    const prefix = key.slice(0, colon);
    if (lookupNamespaceUri(namespaces, prefix) === expected.namespaceUri) {
      return { key, value: attributes[key]! };
    }
  }
  return undefined;
};

/** Formats a qualified attribute/element name from a resolved codec name. */
export const formatQualifiedName = (name: ResolvedCodecName) =>
  name.prefix === undefined ? name.localName : `${name.prefix}:${name.localName}`;
