/** Default-off, process-local configuration. No remote lookup or import-time snapshot. */
export function isDealScoreEnabled(
  environment: { DEAL_SCORE_ENABLED?: string } = process.env,
): boolean {
  return environment.DEAL_SCORE_ENABLED === "true";
}
