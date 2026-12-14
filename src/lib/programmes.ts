// The three programmes, with Natascha's descriptions word for word (Moon and Silks issue #3, 11 Dec 2026).
export const PROGRAMMES = [
  {
    key: 'tamarins',
    name: 'Tiny Tamarins',
    description:
      'Tiny Tamarins is an introductory class for little ones who are ready to burn some energy, build some coordination and have some fun on our aerial equipment! Parents are encouraged to support littler ones or those little monkeys who are a bit shy to try it alone.',
  },
  {
    key: 'lemurs',
    name: 'Little Lemurs',
    description:
      'Little Lemurs is an action packed class with an obstacle course, beginners juggling and spinning plates, acro balances, and learning basic skills on aerial silks, trapeze and lyra. Extensions are available for those who are a bit more experienced and ready for more of a challenge!',
  },
  {
    key: 'monkeys',
    name: 'Mighty Monkeys',
    description:
      'Mighty Monkeys is a teen and adults session where everyone is encouraged to step outside their comfort zone, focus on building strength, and have a laugh and some fun!',
  },
] as const;

export type ProgrammeKey = (typeof PROGRAMMES)[number]['key'];
