/** Highlights `@调研` style mentions inside plain-text dispatch messages. */
export function renderWithMentions(text: string) {
  // The capturing group makes split() return [plain, mention, plain, mention, ...].
  return text.split(/(@[^\s，。、；：,.;:]+)/g).map((part, i) =>
    i % 2 === 1 ? (
      <span
        key={i}
        className="rounded-md bg-brand-soft px-1 py-0.5 font-semibold text-brand"
      >
        {part}
      </span>
    ) : (
      <span key={i}>{part}</span>
    ),
  );
}
