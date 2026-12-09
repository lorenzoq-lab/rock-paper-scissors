import type { Avatar } from '@rps/shared';
import { AvatarIcon, avatarSkins } from '../skins/avatars';

interface Props {
  value: Avatar;
  onChange(avatar: Avatar): void;
  disabled?: boolean;
}

export function AvatarPicker({ value, onChange, disabled }: Props) {
  return (
    <div className="avatar-picker" role="radiogroup" aria-label="Avatar">
      {avatarSkins.map(({ id, label }) => (
        <button
          key={id}
          type="button"
          role="radio"
          aria-checked={value === id}
          aria-label={label}
          className="avatar-picker__option"
          disabled={disabled}
          onClick={() => onChange(id)}
        >
          <AvatarIcon avatar={id} size={40} />
        </button>
      ))}
    </div>
  );
}
