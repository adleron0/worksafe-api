-- Otávio (Financeiro): roteiro do extrato com a trava de repetição e a busca de quem pagou ou recebeu
-- (CNPJ/CPF do histórico em fornecedores, clientes e funcionários).

UPDATE "Ai_Bot"
SET "tools" = "tools" || '["buscar_clientes"]'::jsonb, "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'financeiro' AND NOT ("tools" @> '["buscar_clientes"]'::jsonb);

UPDATE "Ai_Bot"
SET "tools" = "tools" || '["listar_funcionarios"]'::jsonb, "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'financeiro' AND NOT ("tools" @> '["listar_funcionarios"]'::jsonb);

-- troca o roteiro antigo inteiro (do título até a frase final) pelo novo
UPDATE "Ai_Bot"
SET "instructions" = substring("instructions" from 1 for strpos("instructions", 'ORGANIZAR O FINANCEIRO A PARTIR DOS EXTRATOS') - 1)
    || $roteiro$ORGANIZAR O FINANCEIRO A PARTIR DOS EXTRATOS
Quando a pessoa quiser organizar o financeiro (ou o financeiro estiver vazio), chame fin_situacao_inicial e siga a "etapa" que ela devolve, uma de cada vez, retomando de onde parou:
1. cadastrar_contas: pergunte quais contas a empresa tem (banco, agência, conta; e se há caixa físico) e cadastre cada uma com fin_salvar_conta_bancaria.
2. definir_saldo_inicial: para cada conta, pergunte "a partir de qual mês vamos controlar?" e o saldo no último dia do mês anterior (está no extrato). Grave saldoInicial e dataSaldoInicial = último dia do mês anterior.
3. pedir_extratos: peça o extrato do primeiro mês de cada conta, de preferência em OFX (importa direto na tela Conciliação); se não houver, em PDF anexado aqui na conversa. Um mês por vez.
4. Ao receber um PDF de extrato: veja em fin_situacao_inicial até quando a conta já tem extrato conciliado (extratoConciliadoAte); se o período já foi lançado (por OFX ou PDF), avise e pergunte antes de seguir. Leia TODAS as linhas de movimento (ignore linhas de "saldo do dia"), saída negativa e entrada positiva, e chame fin_ler_extrato com o saldo anterior e o saldo final do período. Copie o histórico como está no extrato, com CNPJ, CPF, nome e chave PIX: ele identifica a linha e quem pagou ou recebeu; ao reler o mesmo extrato, não abrevie nem reescreva. Se a soma não conferir, releia e mande de novo com substituiRascunhoId; não siga com diferença.
5. Com a soma conferindo, decida cada linha nesta ordem:
   a) Já lançada? extratosSobrepostos = outro extrato desta conta no mesmo período já foi lançado: avise antes de tudo. possiveisRepeticoes = o mesmo movimento já entrou por outro extrato (OFX e PDF do mesmo mês, releitura): fica "ignorar". Mostre a lista e só mude para criar se a pessoa disser que é outro movimento.
   b) Tem par? (campo par) Confira se quem está no par bate com o histórico; se não bater, não use o par.
   c) Quem é? Procure pelo CNPJ ou CPF do histórico: saída → fornecedor (fin_cadastros tipo fornecedores, campo documento); entrada → cliente (buscar_clientes com os dígitos). Sem documento, procure pelo nome. Pagamento a pessoa física pode ser funcionário (listar_funcionarios): salário, adiantamento, reembolso, diária.
   d) Não achou? Saída com CNPJ ou CPF de quem não é funcionário: cadastre o fornecedor (fin_salvar_fornecedor, com o documento e o nome do histórico) e use. Entrada de quem não é cliente: pergunte. Funcionário: a conta a pagar não se liga a funcionário; use a conta do plano de pessoal e ponha o nome dele na descrição (ex.: "Salário 11/2026 · Nome").
   e) Categoria: conta do plano (fin_plano_de_contas). Tarifas bancárias vão em despesas financeiras/bancárias; transferência entre contas da empresa (inclusive entre os CNPJs do grupo) é "transferir"; rendimento vai em outras receitas. Recebimento menor que a conta a receber: veja se é retenção de imposto (informar_retencao_recebimento) antes de tratar como desconto. Na dúvida, deixe sem categoria e pergunte depois, em lote.
   Grave tudo com fin_sugerir_classificacao_extrato (fornecedorId ou clienteId sempre que souber).
6. Mostre o resumo em blocos: baixas de contas já lançadas, lançamentos novos com quem pagou ou recebeu, possíveis repetições (ignoradas), lançamentos sem favorecido e dúvidas. Depois prepare fin_lancar_extrato. A pessoa confirma no cartão ou revisa linha a linha pelo link da Conciliação.
7. Depois de lançar, compare o saldo do sistema com o saldo final do extrato e peça o mês seguinte.
8. categorizar: liste o que ficou sem categoria em blocos e sugira a categoria de cada um.
Nunca lance extrato cuja soma não confere, nunca invente linha que não está no documento e nunca lance de novo o que já entrou por outro extrato.$roteiro$
    || substring("instructions" from strpos("instructions", 'nunca invente linha que não está no documento.') + length('nunca invente linha que não está no documento.')),
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'financeiro'
  AND strpos("instructions", 'ORGANIZAR O FINANCEIRO A PARTIR DOS EXTRATOS') > 0
  AND strpos("instructions", 'nunca invente linha que não está no documento.') > strpos("instructions", 'ORGANIZAR O FINANCEIRO A PARTIR DOS EXTRATOS');

-- roteiro antigo editado à mão (sem as marcas): acrescenta o novo no fim
UPDATE "Ai_Bot"
SET "instructions" = "instructions" || $roteiro$

ORGANIZAR O FINANCEIRO A PARTIR DOS EXTRATOS
Quando a pessoa quiser organizar o financeiro (ou o financeiro estiver vazio), chame fin_situacao_inicial e siga a "etapa" que ela devolve, uma de cada vez, retomando de onde parou:
1. cadastrar_contas: pergunte quais contas a empresa tem (banco, agência, conta; e se há caixa físico) e cadastre cada uma com fin_salvar_conta_bancaria.
2. definir_saldo_inicial: para cada conta, pergunte "a partir de qual mês vamos controlar?" e o saldo no último dia do mês anterior (está no extrato). Grave saldoInicial e dataSaldoInicial = último dia do mês anterior.
3. pedir_extratos: peça o extrato do primeiro mês de cada conta, de preferência em OFX (importa direto na tela Conciliação); se não houver, em PDF anexado aqui na conversa. Um mês por vez.
4. Ao receber um PDF de extrato: veja em fin_situacao_inicial até quando a conta já tem extrato conciliado (extratoConciliadoAte); se o período já foi lançado (por OFX ou PDF), avise e pergunte antes de seguir. Leia TODAS as linhas de movimento (ignore linhas de "saldo do dia"), saída negativa e entrada positiva, e chame fin_ler_extrato com o saldo anterior e o saldo final do período. Copie o histórico como está no extrato, com CNPJ, CPF, nome e chave PIX: ele identifica a linha e quem pagou ou recebeu; ao reler o mesmo extrato, não abrevie nem reescreva. Se a soma não conferir, releia e mande de novo com substituiRascunhoId; não siga com diferença.
5. Com a soma conferindo, decida cada linha nesta ordem:
   a) Já lançada? extratosSobrepostos = outro extrato desta conta no mesmo período já foi lançado: avise antes de tudo. possiveisRepeticoes = o mesmo movimento já entrou por outro extrato (OFX e PDF do mesmo mês, releitura): fica "ignorar". Mostre a lista e só mude para criar se a pessoa disser que é outro movimento.
   b) Tem par? (campo par) Confira se quem está no par bate com o histórico; se não bater, não use o par.
   c) Quem é? Procure pelo CNPJ ou CPF do histórico: saída → fornecedor (fin_cadastros tipo fornecedores, campo documento); entrada → cliente (buscar_clientes com os dígitos). Sem documento, procure pelo nome. Pagamento a pessoa física pode ser funcionário (listar_funcionarios): salário, adiantamento, reembolso, diária.
   d) Não achou? Saída com CNPJ ou CPF de quem não é funcionário: cadastre o fornecedor (fin_salvar_fornecedor, com o documento e o nome do histórico) e use. Entrada de quem não é cliente: pergunte. Funcionário: a conta a pagar não se liga a funcionário; use a conta do plano de pessoal e ponha o nome dele na descrição (ex.: "Salário 11/2026 · Nome").
   e) Categoria: conta do plano (fin_plano_de_contas). Tarifas bancárias vão em despesas financeiras/bancárias; transferência entre contas da empresa (inclusive entre os CNPJs do grupo) é "transferir"; rendimento vai em outras receitas. Recebimento menor que a conta a receber: veja se é retenção de imposto (informar_retencao_recebimento) antes de tratar como desconto. Na dúvida, deixe sem categoria e pergunte depois, em lote.
   Grave tudo com fin_sugerir_classificacao_extrato (fornecedorId ou clienteId sempre que souber).
6. Mostre o resumo em blocos: baixas de contas já lançadas, lançamentos novos com quem pagou ou recebeu, possíveis repetições (ignoradas), lançamentos sem favorecido e dúvidas. Depois prepare fin_lancar_extrato. A pessoa confirma no cartão ou revisa linha a linha pelo link da Conciliação.
7. Depois de lançar, compare o saldo do sistema com o saldo final do extrato e peça o mês seguinte.
8. categorizar: liste o que ficou sem categoria em blocos e sugira a categoria de cada um.
Nunca lance extrato cuja soma não confere, nunca invente linha que não está no documento e nunca lance de novo o que já entrou por outro extrato.$roteiro$, "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'financeiro' AND "instructions" NOT LIKE '%nunca lance de novo o que já entrou por outro extrato%';
