# Viagens de parceiros

## Quem pode operar

O portal identifica a parceria pela sessão. As operações do dashboard exigem um utilizador do back-office com acesso a Parcerias e validam a ligação atual entre a organização e a página. O servidor guarda o autor das reservas feitas pela LuxMotion separadamente dos utilizadores do parceiro.

| Ação no dashboard | Acesso |
| --- | --- |
| Consultar clientes, grupos, circuitos e escalas | Parcerias em leitura |
| Criar e alterar planos e registar passageiros | Parcerias em edição |
| Eliminar fichas de clientes e grupos sem reservas | Parcerias em edição e capacidade de apagar |
| Consultar o relatório financeiro e os extratos | Parcerias em leitura e acesso a valores |
| Cotar e confirmar lotes | Parcerias e Reservas em edição e acesso a valores |
| Usar a conta mensal ou reenviar uma fatura | Exige também a capacidade de gerir pagamentos |

Só a LuxMotion define a margem. No portal, só o titular pode reservar a crédito. A autorização está ligada aos dados de faturação da agência.

## Reservas e acompanhamento

O lote admite até 20 viaturas. Cada linha tem o seu percurso favorito, hora, adultos, malas de porão e contacto principal. Crianças, outras bagagens, extras e idas e voltas usam a reserva individual. Uma linha pode ficar fora do lote.

A cotação e a confirmação consultam os trajetos separadamente. A confirmação volta a verificar a disponibilidade das viaturas do grupo, o preço, a margem e, nos cruzeiros, a hora prevista de chegada. A mesma transação grava as reservas, as ligações ao grupo e os movimentos de crédito. Uma falha anula todas as gravações do lote. No pagamento pelo passageiro cada reserva fica pendente com um link próprio.

O parceiro define o limite de embarque. A atualização horária abrange Lisboa, Funchal e Porto Santo. Uma alteração de escala requer revisão. As recolhas já reservadas mantêm-se. A verificação automática de risco corre a cada cinco minutos no dia da escala e usa uma margem de 30 minutos. Numa viagem de sentido único só há previsão de regresso ao navio se o operador assinalar essa opção e o destino continuar a coincidir.

## Faturação e resultados

A emissão da fatura mensal agenda o envio do documento para o destinatário aprovado. Se o fornecedor não confirmar a entrega, conferir o envio antes de repetir. Reenviar usa a mesma fatura. Não há envio retroativo automático das faturas antigas. O aviso de crédito baixo surge com 20% ou menos disponíveis.

Em Parcerias → Empresas → Finanças, o resultado corresponde à receita dos serviços concluídos menos as comissões e os custos base lançados no livro de ganhos dos motoristas. Se faltar algum custo, o resultado fica por apurar. Para serviços antigos sem preço guardado, a estimativa de comissão fica registada com a venda e mantém-se quando a margem da agência muda.

## Integração por ambiente

O contrato do Convex com as novas tabelas, índices e funções precede a atualização do dashboard e do portal. Os novos campos nas tabelas existentes são opcionais. As escalas antigas com horário público continuam ligadas a Lisboa.

Para preparar os resultados históricos no ambiente autorizado, a função interna `agencyFinance.backfillResults` recebe `{}` e percorre as viagens concluídas em páginas de 25. Guarda o progresso e agenda a página seguinte. Pode ser retomada sem duplicar valores. A vista financeira identifica o histórico parcial até `agencyResultProgress.done` ser verdadeiro. Esta preparação não emite documentos nem envia mensagens.

Para validar, comparar o resultado de um circuito concluído com o detalhe do parceiro para o mesmo período e confirmar a indicação de custos em falta. Em ambientes simulados, verificar que os documentos e o envio permanecem em simulação.
