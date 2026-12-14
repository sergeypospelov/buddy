export type ReviewMistake = {
  quote: string;
  correction: string;
  explanation: string;
};

export type ReviewCriterion = {
  id: string;
  score: number | null;
  example: string;
  explanation: string;
};

export type ReviewData = {
  highlight: { quote: string; explanation: string } | null;
  mistakes: ReviewMistake[];
  criteria: ReviewCriterion[];
};

const criterionNames: Record<string, string> = {
  grammar: 'Грамматика',
  tense_consistency: 'Согласованность времён',
  vocabulary: 'Словарный запас',
  coherence: 'Связность речи',
};

export function ReviewPanel({
  review,
  onClose,
  onPractice,
}: {
  review: ReviewData;
  onClose: () => void;
  onPractice: (mistake: ReviewMistake) => void;
}) {
  return (
    <section className="review" aria-label="Разбор разговора">
      <h2>Разбор разговора</h2>

      <h3>Что получилось</h3>
      {review.highlight ? (
        <div className="review-item highlight">
          <q lang="en">{review.highlight.quote}</q>
          <p>{review.highlight.explanation}</p>
        </div>
      ) : (
        <p className="muted">Пока нечего выделить: скажите побольше, и удачная фраза обязательно найдётся.</p>
      )}

      <h3>Что исправить</h3>
      {review.mistakes.length === 0 ? (
        <p className="no-mistakes">Ошибок не найдено.</p>
      ) : (
        <ul className="mistakes">
          {review.mistakes.map((mistake, index) => (
            <li className="review-item mistake" key={`${mistake.quote}-${index}`}>
              <div lang="en">
                <del>{mistake.quote}</del> → <ins>{mistake.correction}</ins>
              </div>
              <p>{mistake.explanation}</p>
              <button
                className="secondary practice-start"
                onClick={(event) => {
                  event.currentTarget.blur();
                  onPractice(mistake);
                }}
              >
                Потренировать
              </button>
            </li>
          ))}
        </ul>
      )}

      <h3>Оценки</h3>
      <ul className="criteria">
        {review.criteria.map((criterion) => (
          <li className="criterion" key={criterion.id} data-criterion={criterion.id}>
            <div className="criterion-head">
              <span>{criterionNames[criterion.id] ?? criterion.id}</span>
              {criterion.score === null ? (
                <span className="muted">Недостаточно данных</span>
              ) : (
                <strong>{criterion.score} из 5</strong>
              )}
            </div>
            {criterion.score !== null && (
              <>
                <q lang="en">{criterion.example}</q>
                <p>{criterion.explanation}</p>
              </>
            )}
          </li>
        ))}
      </ul>

      <button
        onClick={(event) => {
          event.currentTarget.blur();
          onClose();
        }}
      >
        Вернуться к разговору
      </button>
    </section>
  );
}
