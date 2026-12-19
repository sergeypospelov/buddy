export const partners = {
  buddy: {
    name: 'Buddy',
    description: 'Преподаватель английского',
    avatar: '/brand/bear.webp',
  },
  alex: {
    name: 'Alex',
    description: 'Бариста для практики заказа',
    avatar: '/brand/alex.png',
  },
} as const;

export type PartnerId = keyof typeof partners;
