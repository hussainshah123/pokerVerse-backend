import type { FaqEntry } from '../../contracts/accounts.contracts.js';

/** Help centre content (static for launch; moves to remote config / CMS later). */
export const FAQ: readonly FaqEntry[] = [
  {
    id: 'what-is-pokerverse',
    category: 'GENERAL',
    question: 'What is PokerVerse?',
    answer:
      "PokerVerse is a social Texas Hold'em game. You play with virtual chips against friends, other players and practice bots. It is for entertainment only: there is no real-money gambling and nothing you win can be cashed out.",
  },
  {
    id: 'chips-no-cash-value',
    category: 'CHIPS',
    question: 'Do chips have any real-world value?',
    answer:
      'No. Chips are a virtual in-game item with no cash value. They cannot be exchanged for money, prizes or anything outside the game, and cannot be transferred or sold to other players.',
  },
  {
    id: 'get-more-chips',
    category: 'CHIPS',
    question: 'How do I get more chips?',
    answer:
      'Every new account starts with a welcome bonus. You can also claim the free daily reward, complete missions, win hands, or buy optional chip packages in the store. Practice tables never use your chips.',
  },
  {
    id: 'purchase-missing',
    category: 'PURCHASES',
    question: "I bought chips but they didn't arrive. What should I do?",
    answer:
      'Purchases are verified with Apple or Google before chips are added, which can take a moment. Restart the app and open the store. If they still have not arrived, open a support ticket in the Purchases category with the approximate time of purchase; never share your payment card details.',
  },
  {
    id: 'restore-purchases',
    category: 'PURCHASES',
    question: 'How do I restore purchases on a new device?',
    answer:
      'Sign in to the same PokerVerse account, then tap Store > Restore purchases. Subscriptions such as VIP and other restorable items are restored from your Apple or Google account. Consumable chip packages are already in your wallet and follow your PokerVerse account.',
  },
  {
    id: 'vip',
    category: 'VIP',
    question: 'What does VIP include and how do I cancel it?',
    answer:
      'VIP is an optional subscription with bonus daily chips, exclusive avatars and cosmetic perks. It renews automatically until cancelled. Manage or cancel it in your Apple ID or Google Play subscription settings; cancelling keeps VIP until the end of the paid period.',
  },
  {
    id: 'fair-play',
    category: 'FAIR_PLAY',
    question: 'Is the game fair?',
    answer:
      'Yes. Cards are shuffled on our servers with a cryptographically secure random number generator, every action is validated by the server, and your private cards are only ever sent to you. We monitor for collusion, chip dumping and bots, and act on reports.',
  },
  {
    id: 'report-player',
    category: 'FAIR_PLAY',
    question: 'How do I report or block a player?',
    answer:
      'Open the player\'s profile from the table or your friends list and choose Report or Block. Blocked players cannot send you friend requests, invites or messages. Reports are reviewed by our moderation team.',
  },
  {
    id: 'guest-account',
    category: 'ACCOUNT',
    question: 'I play as a guest. How do I keep my progress?',
    answer:
      'Go to Profile > Account and link an email address, or sign in with Google or Apple. Your chips, level and history stay with your account. Guest accounts that are not linked can be lost if you uninstall the app or change devices.',
  },
  {
    id: 'delete-account',
    category: 'ACCOUNT',
    question: 'How do I delete my account or download my data?',
    answer:
      'Go to Profile > Settings > Privacy. "Download my data" gives you a copy of your profile, friends, clubs, tickets and chip history. "Delete account" permanently removes your personal data and signs you out everywhere; your chips and purchases cannot be recovered or refunded afterwards.',
  },
  {
    id: 'responsible-play',
    category: 'GENERAL',
    question: 'Can I limit my playing time or spending?',
    answer:
      'Yes. Use the responsible-play reminders and spending controls in Settings, and the parental controls of your device or app store to restrict purchases. If you feel you are spending too much time or money, take a break and contact support.',
  },
];
