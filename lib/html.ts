/**
 * lit-html template helpers: spread, styleMap, px, joinClasses, cssText,
 * reactAttributes, mountBlock, component, and uniqueId.
 */
import { nothing, render, type TemplateResult } from 'lit-html';
import { AsyncDirective } from 'lit-html/async-directive.js';
import {
  Directive,
  type DirectiveResult,
  directive,
  type ElementPart,
  type PartInfo,
  PartType,
} from 'lit-html/directive.js';
import {
  styleMap as litStyleMap,
  type StyleInfo,
} from 'lit-html/directives/style-map.js';
import { adoptContents } from '@/lib/contents';
import { collect, effect, type Signal, signal } from '@/lib/signal';

adoptContents();

export type { TemplateResult } from 'lit-html';
export { html, noChange, nothing, svg } from 'lit-html';
export { keyed } from 'lit-html/directives/keyed.js';
export { live } from 'lit-html/directives/live.js';
export { createRef, type Ref, ref } from 'lit-html/directives/ref.js';
export { repeat } from 'lit-html/directives/repeat.js';

const UNITLESS = new Set([
  'animation-iteration-count',
  'aspect-ratio',
  'border-image-outset',
  'border-image-slice',
  'border-image-width',
  'column-count',
  'columns',
  'fill-opacity',
  'flex',
  'flex-grow',
  'flex-negative',
  'flex-order',
  'flex-positive',
  'flex-shrink',
  'flood-opacity',
  'font-weight',
  'grid-area',
  'grid-column',
  'grid-column-end',
  'grid-column-span',
  'grid-column-start',
  'grid-row',
  'grid-row-end',
  'grid-row-span',
  'grid-row-start',
  'line-clamp',
  'line-height',
  'opacity',
  'order',
  'orphans',
  'scale',
  'stop-opacity',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-miterlimit',
  'stroke-opacity',
  'stroke-width',
  'tab-size',
  'widows',
  'z-index',
  'zoom',
]);

const UPPER = /[A-Z]/g;

export const styleMap = (styles: Readonly<StyleInfo> | null | undefined) => {
  const given = styles ?? {};
  let written: Record<string, string | number | null | undefined> | undefined;
  for (const [key, value] of Object.entries(given)) {
    if (
      typeof value === 'number' &&
      value !== 0 &&
      !key.startsWith('--') &&
      !UNITLESS.has(key.replace(UPPER, (letter) => `-${letter.toLowerCase()}`))
    ) {
      written ??= { ...given };
      written[key] = `${value}px`;
    }
  }
  return litStyleMap(written ?? given);
};

export const px = <T>(value: T): T | string =>
  typeof value === 'number' && value !== 0 ? `${value}px` : value;

export const joinClasses = (...parts: unknown[]) =>
  parts
    .filter(
      (part): part is string | number =>
        (typeof part === 'string' && part !== '') || typeof part === 'number'
    )
    .join(' ');

export const cssText = (style: StyleInfo | null | undefined) =>
  Object.entries(style ?? {})
    .flatMap(([key, value]) => {
      if (value === undefined || value === null || value === '') {
        return [];
      }
      const property = key.startsWith('--')
        ? key
        : key.replace(UPPER, (letter) => `-${letter.toLowerCase()}`);
      const text =
        typeof value === 'number' &&
        value !== 0 &&
        !property.startsWith('--') &&
        !UNITLESS.has(property)
          ? `${value}px`
          : String(value);
      return [`${property}: ${text}`];
    })
    .join('; ');

export type Content =
  | string
  | number
  | boolean
  | null
  | undefined
  | TemplateResult
  | DirectiveResult
  | Node
  | typeof nothing
  | readonly Content[];

type Listener = (event: any) => unknown;

export type Attrs = {
  [listener: `@${string}`]: Listener | undefined;
} & Record<string, unknown>;

export type OmitOptions<T, K extends PropertyKey> = {
  [P in keyof T as P extends K ? never : P]: T[P];
};

interface Listening {
  handler: (event: Event) => void;
  readonly listener: (event: Event) => void;
}

const setProperty = (element: Element, name: string, value: unknown) => {
  if (value === undefined || value === nothing) {
    return;
  }
  const target = element as unknown as Record<string, unknown>;
  target[name] = value;
  if (element.tagName === 'SELECT') {
    queueMicrotask(() => {
      target[name] = value;
    });
  }
};

const leftOff = (name: string, value: unknown) =>
  value === undefined ||
  value === null ||
  value === nothing ||
  (value === false && !name.startsWith('aria-'));

const writeAttribute = (element: Element, name: string, value: unknown) => {
  const aria = name.startsWith('aria-') && typeof value === 'boolean';
  const text = value === true && !aria ? '' : String(value);
  if (element.getAttribute(name) !== text) {
    element.setAttribute(name, text);
  }
};

class SpreadDirective extends Directive {
  #attributes: Set<string> | undefined;
  readonly #listeners = new Map<string, Listening>();

  constructor(info: PartInfo) {
    super(info);
    if (info.type !== PartType.ELEMENT) {
      throw new Error('spread() goes on an element, among its attributes');
    }
  }

  render(_attrs: Attrs) {
    return nothing;
  }

  override update(part: ElementPart, [attrs]: [Attrs]) {
    const { element } = part;
    const attributes = new Set<string>();
    for (const [key, value] of Object.entries(attrs)) {
      if (key.startsWith('@')) {
        this.#listen(element, key.slice(1), value);
      } else if (key.startsWith('.')) {
        setProperty(element, key.slice(1), value);
      } else {
        const name = key.startsWith('?') ? key.slice(1) : key;
        if (!leftOff(name, value)) {
          attributes.add(name);
          writeAttribute(element, name, value);
        }
      }
    }
    for (const name of this.#attributes ?? []) {
      if (!attributes.has(name)) {
        element.removeAttribute(name);
      }
    }
    for (const [type, listening] of this.#listeners) {
      if (!(`@${type}` in attrs && typeof attrs[`@${type}`] === 'function')) {
        element.removeEventListener(type, listening.listener);
        this.#listeners.delete(type);
      }
    }
    this.#attributes = attributes;
    return nothing;
  }

  #listen(element: Element, type: string, handler: unknown) {
    if (typeof handler !== 'function') {
      return;
    }
    const listening = this.#listeners.get(type);
    if (listening) {
      listening.handler = handler as (event: Event) => void;
      return;
    }
    const added: Listening = {
      handler: handler as (event: Event) => void,
      listener: (event) => added.handler(event),
    };
    element.addEventListener(type, added.listener);
    this.#listeners.set(type, added);
  }
}

export const spread = directive(SpreadDirective);

const REACT_NAMES: Record<string, string> = {
  className: 'class',
  defaultChecked: 'checked',
  defaultValue: 'value',
  htmlFor: 'for',
};

const DASHED =
  /^(?:alignmentBaseline|clipPath|clipRule|dominantBaseline|fillOpacity|fillRule|floodColor|floodOpacity|fontFamily|fontSize|fontWeight|markerEnd|markerMid|markerStart|stopColor|stopOpacity|strokeDasharray|strokeDashoffset|strokeLinecap|strokeLinejoin|strokeMiterlimit|strokeOpacity|strokeWidth|textAnchor|vectorEffect)$/;

const REACT_LISTENER = /^on[A-Z]/;

export const reactAttributes = (props: object): Attrs => {
  const attrs: Attrs = {};
  for (const [key, value] of Object.entries(props)) {
    if (REACT_LISTENER.test(key) && typeof value === 'function') {
      attrs[`@${key.slice(2).toLowerCase()}`] = value;
    } else if (key === 'style' && value && typeof value === 'object') {
      Object.assign(attrs, { style: cssText(value as StyleInfo) });
    } else if (key in REACT_NAMES) {
      attrs[REACT_NAMES[key] as string] = value;
    } else if (DASHED.test(key)) {
      attrs[key.replace(UPPER, (letter) => `-${letter.toLowerCase()}`)] = value;
    } else {
      attrs[key.includes('-') ? key : key.toLowerCase()] = value;
    }
  }
  return attrs;
};

const afterDraw = (run: () => void) => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => {
    port1.close();
    run();
  };
  port2.postMessage(undefined);
};

export const mountBlock = (
  root: HTMLElement,
  Block: () => Content | (() => Content)
) => {
  const [made, stopSetup, start] = collect(Block);
  const view = typeof made === 'function' ? made : () => made;
  const stop = effect(() => {
    render(view(), root);
  });
  afterDraw(start);
  return () => {
    stop();
    stopSetup();
    render(nothing, root);
  };
};

let ids = 0;

export const uniqueId = () => {
  ids += 1;
  return `uid-${ids}`;
};

const liveProps = <P extends object>(first: P) => {
  let current = first;
  const values = new Map<PropertyKey, Signal<unknown>>();
  const props = new Proxy(first, {
    get: (_, key) => {
      let value = values.get(key);
      if (!value) {
        value = signal<unknown>(Reflect.get(current, key));
        values.set(key, value);
      }
      return value.value;
    },
  });
  const set = (next: P) => {
    current = next;
    for (const [key, value] of values) {
      value.value = Reflect.get(next, key);
    }
  };
  return { props, set };
};

type Setup<P> = (props: P) => () => Content;

class Instance extends AsyncDirective {
  #setup: Setup<object> | undefined;
  #props: ReturnType<typeof liveProps<object>> | undefined;
  #draw: (() => Content) | undefined;
  #stop: (() => void) | undefined;

  render(setup: Setup<object>, props: object) {
    if (setup !== this.#setup || !(this.#draw && this.#props)) {
      this.#stop?.();
      const live = liveProps(props);
      const [draw, stop, start] = collect(() => setup(live.props));
      this.#setup = setup;
      this.#props = live;
      this.#draw = draw;
      this.#stop = stop;
      afterDraw(start);
    } else {
      this.#props.set(props);
    }
    return this.#draw();
  }

  protected override disconnected() {
    this.#stop?.();
    this.#setup = undefined;
    this.#draw = undefined;
  }
}

const instance = directive(Instance);

export const component =
  <P extends object>(setup: Setup<P>) =>
  (...[props]: object extends P ? [props?: P] : [props: P]) =>
    instance(setup as Setup<object>, props ?? {});
