// Conversation partners shown in the client. The server owns their system
// prompts; the client only sends the id.
export type PartnerId = 'buddy' | 'barista' | 'teacher';

export type Partner = {
  id: PartnerId;
  name: string;
  description: string;
  avatar: string;
};

export const partners: readonly Partner[] = [
  { id: 'buddy', name: 'Buddy', description: 'Дружелюбный собеседник на любые темы', avatar: '/brand/bear.webp' },
  { id: 'barista', name: 'Mia', description: 'Бариста в кофейне: примет заказ и поболтает у стойки', avatar: '/partners/mia.svg' },
  { id: 'teacher', name: 'Mr. Clark', description: 'Преподаватель: предложит отработать фразу или ситуацию', avatar: '/partners/clark.svg' },
];

export function partnerById(id: PartnerId): Partner {
  return partners.find((partner) => partner.id === id) ?? partners[0];
}
