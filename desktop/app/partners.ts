export type PartnerId = 'buddy' | 'barista' | 'teacher';

export type Partner = {
  id: PartnerId;
  name: string;
  description: string;
  avatar: string;
};

export const partners: Partner[] = [
  {
    id: 'buddy',
    name: 'Buddy',
    description: 'Дружелюбный собеседник для свободной практики на любую тему.',
    avatar: '/brand/bear.webp',
  },
  {
    id: 'barista',
    name: 'Mia',
    description: 'Бариста в уютной кофейне: заказ, добавки и small talk у стойки.',
    avatar: '/partners/mia.svg',
  },
  {
    id: 'teacher',
    name: 'Mr. Clark',
    description: 'Терпеливый преподаватель: поможет отработать нужную фразу.',
    avatar: '/partners/clark.svg',
  },
];

export function partnerById(id: PartnerId): Partner {
  return partners.find((partner) => partner.id === id) ?? partners[0];
}
