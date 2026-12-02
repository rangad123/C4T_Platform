export {
  scoreDeterministic,
  stepsFingerprint,
  compareVerdicts,
  type MatchFacts,
  type Verdict,
} from './score.js'
export { mergeAiVerdicts } from './ai-merge.js'
export {
  findCandidates,
  placeReport,
  recordMatches,
  mergeConfidentDuplicates,
  classifyWithAi,
  type CompareAi,
  type BuildAnalysisInput,
} from './match.service.js'
