/**
 * Avatar skin data — framework-free, so React screens and any battle renderer (DOM today,
 * canvas/PixiJS later) draw avatars from the same registry. Data only stores the id.
 */
import type { Avatar } from '@rps/shared';

export interface AvatarSkin {
  label: string;
  /** One SVG element in a 100×100 viewBox. */
  shape: { tag: 'circle' | 'polygon' | 'rect'; attrs: Record<string, string> };
}

export const AVATAR_SKINS: Record<Avatar, AvatarSkin> = {
  circle: { label: 'Circle', shape: { tag: 'circle', attrs: { cx: '50', cy: '50', r: '38' } } },
  triangle: {
    label: 'Triangle',
    shape: { tag: 'polygon', attrs: { points: '50,12 90,85 10,85' } },
  },
  square: {
    label: 'Square',
    shape: { tag: 'rect', attrs: { x: '16', y: '16', width: '68', height: '68', rx: '6' } },
  },
};

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Builds an avatar <svg> element (for non-React renderers). */
export function createAvatarSvg(avatar: Avatar, size: number): SVGSVGElement {
  const skin = AVATAR_SKINS[avatar];
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', skin.label);
  svg.classList.add('avatar', `avatar--${avatar}`);
  const shape = document.createElementNS(SVG_NS, skin.shape.tag);
  for (const [k, v] of Object.entries(skin.shape.attrs)) shape.setAttribute(k, v);
  svg.appendChild(shape);
  return svg;
}
