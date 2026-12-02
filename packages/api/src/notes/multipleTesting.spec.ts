import { multipleTestingNote, uncorrectedTests } from './multipleTesting';

describe('uncorrectedTests', () => {
  it('finds a test repeated in an apply call with no correction', () => {
    const code =
      'genera <- rownames(tse)\np <- sapply(genera, function(g) {\n  wilcox.test(x[g, ] ~ group)$p.value\n})';
    expect(uncorrectedTests(code, '')).toEqual(['wilcox.test']);
  });

  it('finds model fits in a loop body', () => {
    const code =
      'for (g in genera) {\n  fit <- lm(abundance[g, ] ~ age)\n  out[g] <- coef(summary(fit))[2, 4]\n}';
    expect(uncorrectedTests(code, '')).toEqual(['lm']);
  });

  it('finds tests on two lines', () => {
    const code = 't.test(shannon ~ group, df)\nt.test(chao1 ~ group, df)';
    expect(uncorrectedTests(code, '')).toEqual(['t.test']);
  });

  it('passes corrected or self-adjusting analyses', () => {
    const repeated = 'p <- sapply(genera, function(g) wilcox.test(x[g, ] ~ group)$p.value)';
    expect(uncorrectedTests(`${repeated}\nq <- p.adjust(p, "BH")`, '')).toEqual([]);
    expect(uncorrectedTests(repeated, 'genus  p  padj')).toEqual([]);
    const selfAdjusting = `res <- ancombc2(tse, fix_formula = "group")\n${repeated}`;
    expect(uncorrectedTests(selfAdjusting, '')).toEqual([]);
  });

  it('passes one test, one model, a loop without tests, and tests in comments', () => {
    const single =
      'means <- df |> group_by(group) |> summarise(m = mean(x))\nwilcox.test(x ~ group, df)';
    expect(uncorrectedTests(single, '')).toEqual([]);
    expect(uncorrectedTests('fit <- lm(y ~ x)\nanova(fit)', '')).toEqual([]);
    expect(uncorrectedTests('for (i in 1:3) print(i)\nt.test(x)', '')).toEqual([]);
    expect(uncorrectedTests('t.test(x) # then t.test(y)', '')).toEqual([]);
  });
});

describe('multipleTestingNote', () => {
  it('tells the agent what to do, and says nothing when there is nothing to correct', () => {
    const note = multipleTestingNote('t.test(a)\nt.test(b)', '');
    expect(note).toContain('several p-values from t.test()');
    expect(note).toContain('rerun the cell with its cell_id and its updated choices');
    expect(multipleTestingNote('t.test(a)', '')).toBe('');
  });
});
