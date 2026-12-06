// Warm-up questions for an empty conversation. They live in the client: no
// network round trip, and the choice is predictable in tests.
export const warmupTopics: readonly string[] = [
  'What did you do last weekend?',
  'What is your favourite way to spend a free evening?',
  'If you could travel anywhere next month, where would you go?',
  'What is the best meal you have had recently?',
  'What kind of music do you listen to when you study?',
  'Tell me about a film or series you enjoyed lately.',
  'What is something new you learned this week?',
  'Do you prefer mornings or evenings? Why?',
  'What hobby would you like to try one day?',
  'Who is a person that inspires you, and why?',
  'What does a perfect day look like for you?',
  'What was your favourite subject at school?',
  'How do you usually get to university or work?',
  'What is a small thing that always makes you happy?',
  'Tell me about your hometown.',
  'What app do you use the most on your phone?',
  'Do you like cooking? What do you usually make?',
  'What is the most interesting place you have visited?',
  'What are your plans for the next holidays?',
  'Do you play any sports or do any exercise?',
  'What book would you recommend to a friend?',
  'What would you do with an extra hour every day?',
  'Are you a cat person or a dog person?',
  'What is a skill you are proud of?',
  'What was the last thing that made you laugh?',
  'What is your favourite season and why?',
  'If you could learn any language besides English, which would it be?',
  'What is a tradition in your family that you like?',
  'What do you usually do to relax after a long day?',
  'What job did you want to have as a child?',
];

/** Picks a random topic that differs from `current`. */
export function nextTopic(current: string | null, random: () => number = Math.random): string {
  const choices = warmupTopics.filter((topic) => topic !== current);
  return choices[Math.floor(random() * choices.length) % choices.length];
}
