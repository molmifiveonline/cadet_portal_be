const readInterviewJson = (value) => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

const getInterviewTotal = (evaluationParameters, evaluationScore) => {
  const { appearance, communication, conduct_manners, general_questions } =
    readInterviewJson(evaluationParameters) ?? {};
  const marks = [appearance, communication, conduct_manners, general_questions, evaluationScore]
    .filter((value) => typeof value === 'number' || (typeof value === 'string' && value.trim()))
    .map(Number)
    .filter(Number.isFinite);
  return marks.length ? Number(marks.reduce((total, mark) => total + mark, 0).toFixed(2)) : null;
};

module.exports = { readInterviewJson, getInterviewTotal };
