/** A scheduled skill's result as its user reads it: the skill, then what it returned. */
export function skillResultMessage(result: { skillName: string; text: string }): string {
  return `⏰ ${result.skillName}\n\n${result.text}`;
}
