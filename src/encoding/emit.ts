import * as Channel from "effect/Channel";
import * as Effect from "effect/Effect";
import { Xml as EncodingXml } from "effect/encoding";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";
import * as SchemaIssue from "effect/SchemaIssue";

import { ActiveNamespaces, type NamespaceUndo } from "../namespace/prefix.ts";
import { validateBinding, xmlNamespace } from "../namespace/validation.ts";
import type { ResolvedCodecName } from "../schema/codec-name.ts";
import type { EncodeState } from "../schema/context.ts";
import {
  declareNamespacesFromAttributes,
  isNamespaceDeclarationKey,
  lookupNamespaceUri,
  type XmlChild,
  type XmlElement,
} from "./element.ts";

export interface DeclarationOptions {
  readonly version?: "1.0";
  readonly encoding?: string;
  readonly standalone?: boolean;
}

export interface NamespaceBindingOption {
  readonly namespaceUri: string;
  readonly prefix?: string;
}

export interface EmitOptions {
  readonly declaration?: boolean | DeclarationOptions;
  readonly namespaces?: ReadonlyArray<NamespaceBindingOption>;
}

const XmlDeclaration = Schema.TaggedStruct("Declaration", {
  version: Schema.String,
  encoding: Schema.optionalKey(Schema.String),
  standalone: Schema.optionalKey(Schema.Boolean),
});

interface DeclarationFields {
  version: string;
  encoding?: string;
  standalone?: boolean;
}

const emptyNamespaces: EncodingXml.Namespaces = {
  declarations: Object.create(null) as Record<string, string>,
  parent: undefined,
};

const makeDeclarationEvent = (
  declaration: boolean | DeclarationOptions | undefined,
  input: XmlElement,
  options: SchemaAST.ParseOptions,
): Effect.Effect<EncodingXml.Declaration | undefined, SchemaIssue.Issue> => {
  if (declaration === undefined || declaration === false) return Effect.succeed(undefined);
  if (declaration === true) {
    return Effect.succeed(XmlDeclaration.make({ version: "1.0", encoding: "UTF-8" }));
  }
  const version = declaration.version ?? "1.0";
  if (version !== "1.0") {
    return Effect.fail(
      new SchemaIssue.InvalidValue(
        { message: 'XML declaration version must be "1.0"' },
        input,
        options,
      ),
    );
  }
  const fields: DeclarationFields = { version };
  if (declaration.encoding !== undefined) fields.encoding = declaration.encoding;
  if (declaration.standalone !== undefined) fields.standalone = declaration.standalone;
  return Effect.succeed(XmlDeclaration.make(fields));
};

interface ResolvedElement {
  readonly name: string;
  readonly namespace: string;
  readonly localName: string;
  readonly namespaces: EncodingXml.Namespaces;
  readonly attributes: Record<string, string>;
  readonly children: Array<ResolvedElement | string>;
}

interface EnterAction {
  readonly kind: "enter";
  readonly child: XmlChild;
  readonly parent: ResolvedElement | undefined;
  readonly parentScope: EncodingXml.Namespaces | undefined;
}

interface ExitAction {
  readonly kind: "exit";
  readonly element: XmlElement;
  readonly undos: ReadonlyArray<NamespaceUndo>;
}

type WalkAction = EnterAction | ExitAction;

const allocatePrefix = (
  active: ActiveNamespaces,
  pinned: ReadonlyMap<string | undefined, string>,
  counter: { next: number },
) => {
  while (true) {
    const candidate = `ns${counter.next++}`;
    if (!active.isBound(candidate) && !pinned.has(candidate)) {
      return candidate;
    }
  }
};

/** Resolves namespace bindings, prefixes, and `Namespaces` scopes across an element tree. */
export const resolveElementTree = (
  root: XmlElement,
  state: EncodeState | undefined,
  emitOptions: EmitOptions,
  schemaOptions: SchemaAST.ParseOptions,
): Effect.Effect<XmlElement, SchemaIssue.Issue> => {
  const active = new ActiveNamespaces();
  const activeElements = new Set<XmlElement>();
  const counter = { next: 0 };
  let resolvedRoot: ResolvedElement | undefined;
  const stack: Array<WalkAction> = [
    { kind: "enter", child: root, parent: undefined, parentScope: undefined },
  ];

  while (stack.length > 0) {
    const action = stack.pop()!;
    if (action.kind === "exit") {
      activeElements.delete(action.element);
      for (let index = action.undos.length - 1; index >= 0; index--) {
        active.exit(action.undos[index]!);
      }
      continue;
    }

    const child = action.child;
    if (Predicate.isString(child)) {
      if (child.length > 0 && action.parent !== undefined) {
        action.parent.children.push(child);
      }
      continue;
    }

    if (activeElements.has(child)) {
      return Effect.fail(
        new SchemaIssue.InvalidValue({ message: "Cyclic XML element value" }, child, schemaOptions),
      );
    }

    const undos: Array<NamespaceUndo> = [];
    const pinned = new Map<string | undefined, string>();
    const declarations: Array<readonly [string, string]> = [];
    const isRoot = action.parent === undefined;

    const bindDeclaration = (prefix: string | undefined, namespaceUri: string) => {
      undos.push(active.enter(prefix, namespaceUri));
      pinned.set(prefix, namespaceUri);
      const attrName = prefix === undefined ? "xmlns" : `xmlns:${prefix}`;
      declarations.push([attrName, namespaceUri]);
    };

    const meta = state?.elements.get(child);

    if (isRoot && emitOptions.namespaces !== undefined) {
      for (const binding of emitOptions.namespaces) {
        const issue = validateBinding(binding.prefix, binding.namespaceUri);
        if (issue !== undefined) {
          return Effect.fail(new SchemaIssue.InvalidValue({ message: issue }, root, schemaOptions));
        }
        if (binding.prefix === "xml") continue;
        const existing = pinned.get(binding.prefix);
        if (existing !== undefined && existing !== binding.namespaceUri) {
          return Effect.fail(
            new SchemaIssue.InvalidValue(
              {
                message: `Conflicting root namespace bindings for prefix ${JSON.stringify(binding.prefix ?? "")}`,
              },
              root,
              schemaOptions,
            ),
          );
        }
        if (existing === undefined) {
          bindDeclaration(binding.prefix, binding.namespaceUri);
        }
      }

      if (meta !== undefined) {
        const hoistedDefault = pinned.get(undefined);
        if (
          hoistedDefault !== undefined &&
          hoistedDefault !== "" &&
          meta.name.namespaceUri === undefined
        ) {
          return Effect.fail(
            new SchemaIssue.InvalidValue(
              {
                message: "Cannot hoist a default namespace onto an unnamespaced XML root element",
              },
              root,
              schemaOptions,
            ),
          );
        }
        if (meta.name.prefix !== undefined && meta.name.namespaceUri !== undefined) {
          const hoisted = pinned.get(meta.name.prefix);
          if (hoisted !== undefined && hoisted !== meta.name.namespaceUri) {
            return Effect.fail(
              new SchemaIssue.InvalidValue(
                {
                  message: `Hoisted root prefix ${JSON.stringify(meta.name.prefix)} conflicts with root element namespace ${JSON.stringify(meta.name.namespaceUri)}`,
                },
                root,
                schemaOptions,
              ),
            );
          }
        }
        for (const attr of meta.attributes) {
          if (attr.name.prefix !== undefined && attr.name.namespaceUri !== undefined) {
            const hoisted = pinned.get(attr.name.prefix);
            if (hoisted !== undefined && hoisted !== attr.name.namespaceUri) {
              return Effect.fail(
                new SchemaIssue.InvalidValue(
                  {
                    message: `Hoisted root prefix ${JSON.stringify(attr.name.prefix)} conflicts with root attribute namespace ${JSON.stringify(attr.name.namespaceUri)}`,
                  },
                  root,
                  schemaOptions,
                ),
              );
            }
          }
        }
      }
    }

    const ensurePrefix = (name: ResolvedCodecName, isAttribute: boolean): string | undefined => {
      const namespaceUri = name.namespaceUri;
      if (namespaceUri === undefined) {
        if (isAttribute) return undefined;
        const activeDefault = active.resolve(undefined);
        if (activeDefault !== undefined && activeDefault !== "") {
          bindDeclaration(undefined, "");
        }
        return undefined;
      }

      if (namespaceUri === xmlNamespace) return "xml";

      if (name.prefix !== undefined) {
        if (active.resolve(name.prefix) === namespaceUri) {
          pinned.set(name.prefix, namespaceUri);
          return name.prefix;
        }
        if (!pinned.has(name.prefix)) {
          bindDeclaration(name.prefix, namespaceUri);
          return name.prefix;
        }
      }

      const existing = active.findPrefix(namespaceUri, !isAttribute);
      if (existing !== undefined) {
        pinned.set(existing.prefix, namespaceUri);
        return existing.prefix;
      }

      if (!isAttribute && !pinned.has(undefined)) {
        bindDeclaration(undefined, namespaceUri);
        return undefined;
      }

      const allocated = allocatePrefix(active, pinned, counter);
      bindDeclaration(allocated, namespaceUri);
      return allocated;
    };

    let tagName: string;
    let resolvedLocalName: string;
    let resolvedNamespace: string;
    const attrs: Record<string, string> = Object.create(null) as Record<string, string>;

    if (meta !== undefined) {
      const elementPrefix = ensurePrefix(meta.name, false);
      tagName =
        elementPrefix === undefined
          ? meta.name.localName
          : `${elementPrefix}:${meta.name.localName}`;
      resolvedLocalName = meta.name.localName;
      resolvedNamespace = meta.name.namespaceUri ?? "";

      const resolvedAttrs: Array<readonly [string, string]> = [];
      for (const attr of meta.attributes) {
        const attrPrefix = ensurePrefix(attr.name, true);
        const attrName =
          attrPrefix === undefined ? attr.name.localName : `${attrPrefix}:${attr.name.localName}`;
        resolvedAttrs.push([attrName, attr.value]);
      }

      for (const [key, value] of declarations) {
        attrs[key] = value;
      }
      for (const [key, value] of resolvedAttrs) {
        attrs[key] = value;
      }
    } else {
      tagName = child.name;
      const ownDeclaredPrefixes = new Set<string | undefined>();
      for (const [key, value] of declarations) {
        attrs[key] = value;
        ownDeclaredPrefixes.add(key === "xmlns" ? undefined : key.slice(6));
      }
      for (const key of Object.keys(child.attributes)) {
        const value = child.attributes[key]!;
        if (isNamespaceDeclarationKey(key)) {
          const prefix = key === "xmlns" ? undefined : key.slice(6);
          undos.push(active.enter(prefix, value));
          ownDeclaredPrefixes.add(prefix);
          attrs[key] = value;
        }
      }

      // Materialize inherited namespace bindings from a collected raw element when missing in active scope
      if (child.namespaces !== undefined) {
        const materializePrefix = (prefix: string | undefined) => {
          if (prefix === "xml" || ownDeclaredPrefixes.has(prefix)) return;
          const inheritedUri = lookupNamespaceUri(child.namespaces, prefix ?? "");
          const activeUri = active.resolve(prefix);
          if (inheritedUri !== undefined && activeUri !== inheritedUri) {
            bindDeclaration(prefix, inheritedUri);
            attrs[prefix === undefined ? "xmlns" : `xmlns:${prefix}`] = inheritedUri;
            ownDeclaredPrefixes.add(prefix);
          } else if (
            prefix === undefined &&
            inheritedUri === undefined &&
            activeUri !== undefined &&
            activeUri !== ""
          ) {
            bindDeclaration(undefined, "");
            attrs["xmlns"] = "";
            ownDeclaredPrefixes.add(undefined);
          }
        };

        const nameColon = child.name.indexOf(":");
        materializePrefix(nameColon > 0 ? child.name.slice(0, nameColon) : undefined);

        for (const key of Object.keys(child.attributes)) {
          if (isNamespaceDeclarationKey(key)) continue;
          const attrColon = key.indexOf(":");
          if (attrColon > 0) materializePrefix(key.slice(0, attrColon));
        }
      }

      for (const key of Object.keys(child.attributes)) {
        if (!isNamespaceDeclarationKey(key)) {
          attrs[key] = child.attributes[key]!;
        }
      }

      const colon = tagName.indexOf(":");
      resolvedLocalName = child.localName ?? (colon > 0 ? tagName.slice(colon + 1) : tagName);
      resolvedNamespace =
        child.namespace ??
        (colon > 0
          ? (active.resolve(tagName.slice(0, colon)) ?? "")
          : (active.resolve(undefined) ?? ""));
    }

    const scope =
      declareNamespacesFromAttributes(action.parentScope, attrs) ??
      action.parentScope ??
      emptyNamespaces;
    const node: ResolvedElement = {
      name: tagName,
      namespace: resolvedNamespace,
      localName: resolvedLocalName,
      namespaces: scope,
      attributes: attrs,
      children: [],
    };
    if (isRoot) resolvedRoot = node;
    else action.parent.children.push(node);

    activeElements.add(child);
    stack.push({ kind: "exit", element: child, undos });
    for (let index = child.children.length - 1; index >= 0; index--) {
      stack.push({
        kind: "enter",
        child: child.children[index]!,
        parent: node,
        parentScope: scope,
      });
    }
  }

  if (resolvedRoot === undefined) {
    return Effect.fail(
      new SchemaIssue.InvalidValue(
        { message: "Expected one encoded XML root element" },
        root,
        schemaOptions,
      ),
    );
  }

  return Effect.succeed(resolvedRoot);
};

const buildEvents = (
  root: XmlElement,
  state: EncodeState | undefined,
  emitOptions: EmitOptions,
  schemaOptions: SchemaAST.ParseOptions,
): Effect.Effect<readonly [EncodingXml.Event, ...Array<EncodingXml.Event>], SchemaIssue.Issue> =>
  Effect.flatMapEager(
    makeDeclarationEvent(emitOptions.declaration, root, schemaOptions),
    (declaration) =>
      Effect.mapEager(resolveElementTree(root, state, emitOptions, schemaOptions), (resolved) => {
        const elementEvents = EncodingXml.toEvents(resolved);
        return declaration === undefined ? elementEvents : [declaration, ...elementEvents];
      }),
  );

/** Emits an encoded XML element tree into an XML 1.0 string via `effect/encoding`. */
export const emitDocumentString = (
  root: XmlElement,
  state: EncodeState | undefined,
  emitOptions: EmitOptions,
  schemaOptions: SchemaAST.ParseOptions,
): Effect.Effect<string, SchemaIssue.Issue> =>
  Effect.flatMapEager(buildEvents(root, state, emitOptions, schemaOptions), (events) =>
    Channel.fromArray([events] as const).pipe(
      Channel.pipeTo(EncodingXml.encodeString()),
      Channel.runCollect,
      Effect.mapError(
        (error) => new SchemaIssue.InvalidValue({ message: error.message }, root, schemaOptions),
      ),
      Effect.map((chunks) => {
        if (chunks.length === 1 && chunks[0]!.length === 1) return chunks[0]![0]!;
        let out = "";
        for (const chunk of chunks) {
          for (const piece of chunk) out += piece;
        }
        return out;
      }),
    ),
  );

/** Emits an encoded XML element tree into UTF-8 XML 1.0 bytes via `effect/encoding`. */
export const emitDocumentBytes = (
  root: XmlElement,
  state: EncodeState | undefined,
  emitOptions: EmitOptions,
  schemaOptions: SchemaAST.ParseOptions,
): Effect.Effect<Uint8Array, SchemaIssue.Issue> =>
  Effect.flatMapEager(buildEvents(root, state, emitOptions, schemaOptions), (events) =>
    Channel.fromArray([events] as const).pipe(
      Channel.pipeTo(EncodingXml.encode()),
      Channel.runCollect,
      Effect.mapError(
        (error) => new SchemaIssue.InvalidValue({ message: error.message }, root, schemaOptions),
      ),
      Effect.map((chunks) => {
        if (chunks.length === 1 && chunks[0]!.length === 1) return chunks[0]![0]!;
        let total = 0;
        for (const chunk of chunks) {
          for (const piece of chunk) total += piece.byteLength;
        }
        const out = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          for (const piece of chunk) {
            out.set(piece, offset);
            offset += piece.byteLength;
          }
        }
        return out;
      }),
    ),
  );
