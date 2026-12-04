const normalizeOptionalScore = (value) => {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  return value;
};

const parseScore = (value) => {
  const score = Number.parseFloat(value);
  return Number.isFinite(score) ? score : null;
};

const getAssessmentScore = ({ ces_test, ces_test_2, english_test, essay_writing_mark }) => {
  const english = parseScore(english_test);
  const essay = parseScore(essay_writing_mark);
  const ces = parseScore(normalizeOptionalScore(ces_test_2) ?? ces_test);
  if (ces === null && english === null && essay === null) return null;
  return (ces ?? 0) + (english ?? 0) + (essay ?? 0);
};

module.exports = {
  getAssessmentScore,
  normalizeOptionalScore,
};
