export type CharacterId = 'teacher' | 'barista';

export type Character = {
  id: CharacterId;
  name: string;
  role: string;
  description: string;
  avatar: string;
};

export const CHARACTERS: Character[] = [
  {
    id: 'teacher',
    name: 'Emma',
    role: 'Преподаватель',
    description: 'Добрая преподавательница английского: поддержит разговор и поможет потренировать полезные фразы в спокойном темпе.',
    avatar: '/characters/emma.svg',
  },
  {
    id: 'barista',
    name: 'Marco',
    role: 'Бариста Buddy Café',
    description: 'Дружелюбный бариста: примет заказ, предложит напиток и поговорит с вами о кофе и повседневных делах.',
    avatar: '/characters/marco.svg',
  },
];

export const DEFAULT_CHARACTER: CharacterId = 'teacher';

export function characterById(id: CharacterId | undefined): Character {
  return CHARACTERS.find((character) => character.id === id) ?? CHARACTERS[0];
}
