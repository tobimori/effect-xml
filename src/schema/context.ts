import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type * as SchemaIssue from "effect/SchemaIssue";

import { isXmlElement, type XmlChild, type XmlElement } from "../encoding/element.ts";
import { resolvedCodecName, type CodecName, type ResolvedCodecName } from "./codec-name.ts";
import type { EncodedAttribute, PlacementToken } from "./metadata.ts";
import { associateSource, sourceForIssue, type XmlLocation } from "./provenance.ts";

export interface PlacementBindingsState {
  readonly parent?: PlacementBindingsState;
  readonly token?: PlacementToken;
  readonly name?: ResolvedCodecName;
}

export const PlacementBindings = Context.Reference<PlacementBindingsState>(
  "effect-xml/schema/PlacementBindings",
  { defaultValue: () => ({}) },
);

export const resolvePlacementName = (initial: PlacementBindingsState, token: PlacementToken) => {
  let scope: PlacementBindingsState | undefined = initial;
  while (scope !== undefined) {
    if (scope.token === token) return scope.name;
    scope = scope.parent;
  }
  return undefined;
};

export const placementNameEffect = (explicitName: CodecName, token: PlacementToken) => {
  const ownName = resolvedCodecName(explicitName);
  return ownName === undefined
    ? Effect.map(PlacementBindings, (scope) => resolvePlacementName(scope, token))
    : Effect.succeed(ownName);
};

export interface StructDecodeIssuesState {
  readonly issues: Array<SchemaIssue.Issue>;
  input?: unknown;
}

export const CurrentStructDecodeIssues = Context.Reference<StructDecodeIssuesState | undefined>(
  "effect-xml/schema/CurrentStructDecodeIssues",
  { defaultValue: () => undefined },
);

export type ProjectedNode = XmlChild | ReadonlyArray<XmlChild>;

export interface DecodeState {
  positions: WeakMap<XmlElement, XmlLocation>;
  readonly projections: WeakMap<XmlElement, ReadonlyMap<PropertyKey, ProjectedNode>>;
  /** False-nil source elements mapped to projected views used for schema traversal. */
  projectionAliases?: WeakMap<XmlElement, XmlElement>;
  root?: XmlElement;
  sourceRoot?: XmlElement;
}

export interface XmlElementDecodeContext {
  readonly preservesSpace: boolean;
}

/** The occurrence-local parent context used while decoding one typed element subtree. */
export const CurrentXmlElementDecodeContext = Context.Reference<
  XmlElementDecodeContext | undefined
>("effect-xml/schema/CurrentXmlElementDecodeContext", { defaultValue: () => undefined });

/** Enters one element occurrence, propagating `xml:space`. */
export const enterXmlElementDecodeContext = (
  element: XmlElement,
  parent?: XmlElementDecodeContext,
): XmlElementDecodeContext => {
  const control = Object.hasOwn(element.attributes, "xml:space")
    ? element.attributes["xml:space"]
    : undefined;
  let preservesSpace = parent?.preservesSpace ?? false;
  if (control === "preserve") preservesSpace = true;
  else if (control === "default") preservesSpace = false;
  return { preservesSpace };
};

const isChildArray = (value: ProjectedNode): value is ReadonlyArray<XmlChild> =>
  globalThis.Array.isArray(value);

/** Resolves an issue path starting from an explicit element and branch-local projection map. */
export const locationFromProjection = (
  state: DecodeState,
  start: XmlElement | undefined,
  initialProjection: ReadonlyMap<PropertyKey, ProjectedNode> | undefined,
  path: ReadonlyArray<PropertyKey>,
): XmlLocation | undefined => {
  let current: ProjectedNode | undefined = start;
  let nearest =
    current !== undefined && isXmlElement(current) ? state.positions.get(current) : undefined;
  let first = true;

  for (const key of path) {
    if (current === undefined) break;
    let next: ProjectedNode | undefined;
    if (isChildArray(current)) {
      next = Predicate.isNumber(key) ? current[key] : undefined;
    } else if (isXmlElement(current)) {
      if (first && initialProjection !== undefined) {
        next = initialProjection.get(key);
      } else {
        let projection: XmlElement = current;
        const seen = new Set<XmlElement>();
        while (!seen.has(projection)) {
          seen.add(projection);
          const alias = state.projectionAliases?.get(projection);
          if (alias === undefined) break;
          projection = alias;
        }
        next = state.projections.get(projection)?.get(key);
      }
    } else {
      break;
    }
    first = false;
    if (next === undefined) break;
    current = next;
    if (isXmlElement(current)) nearest = state.positions.get(current) ?? nearest;
  }

  if (current !== undefined && isXmlElement(current)) {
    const location = state.positions.get(current);
    if (location !== undefined) return location;
  }
  return (
    nearest ?? (state.sourceRoot === undefined ? undefined : state.positions.get(state.sourceRoot))
  );
};

/** Resolves a standard Effect issue path against parsed `EncodingXml.Element` nodes. */
const locationAt = (state: DecodeState, path: ReadonlyArray<PropertyKey>) =>
  locationFromProjection(state, state.root, undefined, path);

/** Runs one document decode with private location/projection state. */
export const withXmlDecodeState = <A, R>(
  effect: Effect.Effect<A, SchemaIssue.Issue, R>,
  isolated = false,
) =>
  Effect.flatMap(CurrentDecodeState, (current) => {
    if (!isolated && current !== undefined) return effect;
    const state: DecodeState = {
      positions: new WeakMap(),
      projections: new WeakMap(),
      projectionAliases: new WeakMap(),
    };
    return Effect.provideService(
      Effect.mapError(effect, (issue) => {
        if (sourceForIssue(issue) !== undefined) return issue;
        return associateSource(issue, {
          location: (path) => locationAt(state, path),
        });
      }),
      CurrentDecodeState,
      state,
    );
  });

/** Registers a projection-only element alias while retaining original source locations. */
export const registerProjectionAlias = (
  state: DecodeState | undefined,
  source: XmlElement,
  projected: XmlElement,
) => {
  if (state === undefined) return;
  state.projectionAliases ??= new WeakMap();
  state.projectionAliases.set(source, projected);

  const location = state.positions.get(source);
  if (location !== undefined) state.positions.set(projected, location);
};

export const CurrentDecodeState = Context.Reference<DecodeState | undefined>(
  "effect-xml/schema/CurrentDecodeState",
  { defaultValue: () => undefined },
);

export interface EncodedElementMeta {
  readonly name: ResolvedCodecName;
  readonly attributes: ReadonlyArray<EncodedAttribute>;
}

export interface EncodeState {
  readonly sortKeys: boolean;
  readonly elements: WeakMap<XmlElement, EncodedElementMeta>;
}

interface XmlEncodeOptions {
  readonly sortKeys?: boolean;
}

/** Creates the encode state shared by typed document boundaries. */
export const xmlEncodeState = (options: XmlEncodeOptions): EncodeState => ({
  sortKeys:
    Predicate.isObject(options) &&
    Predicate.hasProperty(options, "sortKeys") &&
    options.sortKeys === true,
  elements: new WeakMap(),
});

export const CurrentEncodeState = Context.Reference<EncodeState | undefined>(
  "effect-xml/schema/CurrentEncodeState",
  { defaultValue: () => undefined },
);
