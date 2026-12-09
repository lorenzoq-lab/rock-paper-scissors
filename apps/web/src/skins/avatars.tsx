/** React view of the avatar skin registry (see avatar-shapes.ts). */
import { AVATARS, type Avatar } from '@rps/shared';
import { createElement } from 'react';
import { AVATAR_SKINS } from './avatar-shapes';

export const avatarSkins = AVATARS.map((id) => ({ id, label: AVATAR_SKINS[id].label }));

export function AvatarIcon({ avatar, size = 48 }: { avatar: Avatar; size?: number }) {
  const { label, shape } = AVATAR_SKINS[avatar];
  return (
    <svg
      viewBox="0 0 100 100"
      width={size}
      height={size}
      role="img"
      aria-label={label}
      className={`avatar avatar--${avatar}`}
    >
      {createElement(shape.tag, shape.attrs)}
    </svg>
  );
}
