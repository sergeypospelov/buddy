type PartnerAvatarProps = {
  partner: { id: string; name: string; avatar: string };
  mouthOpening?: number;
};

export default function PartnerAvatar({ partner, mouthOpening = 0 }: PartnerAvatarProps) {
  const opening = Number.isFinite(mouthOpening) ? Math.max(0, Math.min(1, mouthOpening)) : 0;
  const mouthState = opening < 0.08 ? 'closed' : opening < 0.58 ? 'partial' : 'open';
  const mouthHeight = `${1 + opening * 3}px`;
  return <span
    className="partner-avatar"
    data-partner={partner.id}
    data-mouth-state={mouthState}
    data-mouth-level={opening.toFixed(2)}
  >
    <img src={partner.avatar} width="32" height="32" alt="" />
    <span className="avatar-mouth" style={{ '--mouth-opening': opening, '--mouth-height': mouthHeight } as import('react').CSSProperties} aria-hidden="true" />
  </span>;
}
