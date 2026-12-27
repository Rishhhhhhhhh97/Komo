import { AsyncDirective } from 'lit-html/async-directive.js';
import { directive, type ElementPart } from 'lit-html/directive.js';
import { cn } from '@/lib/utils';
import {
  type Attrs,
  type Content,
  html,
  noChange,
  nothing,
  spread,
} from '@/lib/html';

export interface IphoneOptions extends Attrs {
  /**
   * What the screenshot or video shows, read by screen readers. Leave it
   * empty when the picture is decoration.
   *
   * @default ""
   */
  alt?: string;
  class?: string;
  /** An image that fills the screen, cropped to it from the centre. */
  src?: string;
  /**
   * A video that fills the screen, muted and looping. It plays on its own
   * while it's on screen, with a button to pause it, except under reduced
   * motion, where it waits with its controls showing.
   */
  videoSrc?: string;
}

const PLAY =
  'M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z';
const PAUSE =
  'M6 3h3a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm9 0h3a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z';

const held = new WeakMap<HTMLVideoElement, boolean>();

const show = (video: HTMLVideoElement, paused: boolean) => {
  const button = video.parentElement?.querySelector(
    ':scope > [data-slot=iphone-video-toggle]'
  );
  if (!button) {
    return;
  }
  button.setAttribute('aria-label', paused ? 'Play video' : 'Pause video');
  button.toggleAttribute('data-paused', paused);
  button.querySelector('path')?.setAttribute('d', paused ? PLAY : PAUSE);
};

const shown = (event: Event) =>
  show(event.currentTarget as HTMLVideoElement, event.type === 'pause');

const toggleVideo = (event: Event) => {
  const video = (event.currentTarget as Element).parentElement?.querySelector(
    ':scope > video'
  );
  if (!(video instanceof HTMLVideoElement)) {
    return;
  }
  held.set(video, !video.paused);
  if (video.paused) {
    video.play().catch(() => undefined);
  } else {
    video.pause();
  }
};

class Autoplay extends AsyncDirective {
  #video: HTMLVideoElement | undefined;
  #observer: IntersectionObserver | undefined;

  render() {
    return noChange;
  }

  override update(part: ElementPart) {
    const video = part.element as HTMLVideoElement;
    if (video !== this.#video) {
      this.#video = video;
      queueMicrotask(() => this.#start());
    }
    return noChange;
  }

  protected override disconnected() {
    this.#observer?.disconnect();
    this.#observer = undefined;
  }

  protected override reconnected() {
    this.#start();
  }

  #start() {
    const node = this.#video;
    if (!(node && this.isConnected) || this.#observer) {
      return;
    }
    node.playsInline = true;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      node.controls = true;
      return;
    }
    node.muted = true;
    this.#observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) {
        node.pause();
      } else if (!held.get(node)) {
        node.play().catch(() => show(node, node.paused));
      }
    });
    this.#observer.observe(node);
  }
}

const autoplay = directive(Autoplay);

/**
 * An iPhone drawn around a screen with Dynamic Island, side buttons,
 * rounded display clipping, and optional image or autoplaying video content.
 */
export const Iphone = (options: IphoneOptions = {}, content?: Content) => {
  const { alt = '', class: classes, src, videoSrc, ...attrs } = options;
  return html`<div
    ${spread({
      class: cn('relative aspect-[434/882] w-full max-w-[434px]', classes),
      'data-slot': 'iphone',
      ...attrs,
    })}
  >
    <svg
      aria-hidden="true"
      class="absolute inset-0 size-full"
      data-slot="iphone-frame"
      fill="none"
      viewBox="0 0 434 882"
    >
      <path
        class="fill-border"
        d="M3 170H2a1.5 1.5 0 0 0-1.5 1.5v31A1.5 1.5 0 0 0 2 204h1Z"
      />
      <path
        class="fill-border"
        d="M3 234H2a1.5 1.5 0 0 0-1.5 1.5v61A1.5 1.5 0 0 0 2 298h1Z"
      />
      <path
        class="fill-border"
        d="M3 316H2a1.5 1.5 0 0 0-1.5 1.5v61A1.5 1.5 0 0 0 2 380h1Z"
      />
      <path
        class="fill-border"
        d="M431 280h1a1.5 1.5 0 0 1 1.5 1.5v101a1.5 1.5 0 0 1-1.5 1.5h-1Z"
      />
      <rect class="fill-border" height="882" rx="72" width="428" x="3" />
      <rect
        class="fill-card"
        height="875"
        rx="68.5"
        width="421"
        x="6.5"
        y="3.5"
      />
      <rect class="fill-border" height="3" rx="1.5" width="80" x="177" y="8" />
    </svg>
    <div
      class="absolute inset-x-[4.9539%] inset-y-[2.2109%] isolate overflow-hidden rounded-[14.0665%/6.5243%] bg-muted"
      data-slot="iphone-screen"
    >
      ${src
        ? html`<img
            alt=${videoSrc ? '' : alt}
            class="absolute inset-0 -z-10 size-full object-cover"
            height="843"
            src=${src}
            width="391"
          />`
        : nothing}${videoSrc
        ? html`<video
            aria-label=${alt || nothing}
            class="absolute inset-0 -z-10 size-full object-cover"
            loop
            .muted=${true}
            preload="none"
            src=${videoSrc}
            @pause=${shown}
            @play=${shown}
            ${autoplay()}
          ></video>`
        : nothing}${content}${videoSrc
        ? html`<button
            aria-label="Pause video"
            class=${cn(
              'absolute end-4 bottom-4 flex size-8 items-center justify-center rounded-full bg-background/80 text-foreground shadow-xs outline-none backdrop-blur-sm transition-opacity motion-reduce:hidden',
              'in-[[data-slot=iphone-screen]:hover]:opacity-100 opacity-0 pointer-coarse:opacity-100 focus-visible:opacity-100 focus-visible:ring-[3px] focus-visible:ring-ring/50 data-paused:opacity-100'
            )}
            data-slot="iphone-video-toggle"
            type="button"
            @click=${toggleVideo}
          >
            <svg
              aria-hidden="true"
              class="size-3.5"
              fill="currentColor"
              viewBox="0 0 24 24"
            >
              <path d=${PAUSE} />
            </svg>
          </button>`
        : nothing}
    </div>
    <svg
      aria-hidden="true"
      class="pointer-events-none absolute inset-0 size-full"
      data-slot="iphone-island"
      fill="none"
      viewBox="0 0 434 882"
    >
      <rect
        class="fill-foreground dark:fill-background"
        height="36"
        rx="18"
        width="124"
        x="155"
        y="31"
      />
      <circle class="fill-muted-foreground/30" cx="260" cy="49" r="6" />
    </svg>
  </div>`;
};
