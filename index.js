// ============================================================
//  AEG Proteção Veicular – API Principal
//  Versão 2.0 – Com distribuição automática de leads,
//  relatórios semanais e integração de analytics
// ============================================================

const express = require('express');
const cors = require('cors');
const { PrismaClient } = require('@prisma/client');
const { setupRealtimeListener } = require('./webhook-leads');

const app = express();
const prisma = new PrismaClient();

const corsOptions = {
  origin: [
    'https://front-aeg.vercel.app',
    'http://localhost:3000',
    'http://179.116.64.79:3000',
    'http://162.120.186.81:3000'
    // Adicione outros domínios permitidos aqui se necessário
  ],
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true,
};

app.use(cors(corsOptions));
app.options(/(.*)/, cors(corsOptions)); // Responde ao preflight em todas as rotas
app.use(express.json());

// Inicia o listener em tempo real para leads
setupRealtimeListener(app);

// ============================================================
//  UTILITÁRIOS
// ============================================================

/** Pontua o lead conforme os campos preenchidos */
function calcularScore(lead) {
  let score = 0;
  if (lead.veiculo) score += 30;
  if (lead.origem) score += 10;
  if (lead.observacoes) score += 10;
  if (lead.utm_source) score += 5;
  return score;
}

/** Converte score em classificação */
function classificarLead(score) {
  if (score >= 40) return 'quente';
  if (score >= 20) return 'morno';
  return 'frio';
}

/**
 * Distribui o lead de forma igualitária na prática:
 * entre quem ainda não atingiu o limite HOJE, escolhe quem tem MENOS
 * atribuições ativas no total (histórico). Assim 9 leads / 2 vendedores → 5 e 4;
 * com 3 vendedores e 30 leads → 10 cada (diferença máxima de 1 entre quem recebe).
 */
async function distribuirLead() {
  const hoje = new Date();
  hoje.setHours(0, 0, 0, 0);

  const vendedores = await prisma.vendedor.findMany({
    where: { ativo: true },
    include: {
      atribuicoes: {
        where: { ativo: true },
        select: { id: true, data_atribuicao: true },
      },
    },
  });

  if (vendedores.length === 0) return null;

  const scored = vendedores.map((v) => {
    const all = v.atribuicoes || [];
    const hojeCount = all.filter((a) => new Date(a.data_atribuicao) >= hoje).length;
    return {
      vendedor: v,
      totalCount: all.length,
      hojeCount,
    };
  });

  const disponiveis = scored.filter((x) => x.hojeCount < x.vendedor.max_leads_dia);
  if (disponiveis.length === 0) return null;

  disponiveis.sort((a, b) => {
    if (a.totalCount !== b.totalCount) return a.totalCount - b.totalCount;
    return String(a.vendedor.id).localeCompare(String(b.vendedor.id));
  });

  return { vendedor: disponiveis[0].vendedor, metodo: 'roundrobin' };
}

// ============================================================
//  HEALTH CHECK
// ============================================================

app.get('/', (req, res) => {
  res.json({ status: 'ok', versao: '2.0', servico: 'AEG Proteção Veicular API' });
});

// ============================================================
//  LEADS
// ============================================================

/**
 * POST /leads
 * Cria lead e distribui automaticamente para a equipe comercial.
 * Aceita parâmetros UTM para rastreamento de campanhas.
 */
app.post('/leads', async (req, res) => {
  try {
    const {
      nome, telefone, cidade, estado,
      veiculo, origem, observacoes,
      utm_source, utm_medium, utm_campaign, utm_content, ga_client_id,
    } = req.body;

    if (!nome || !telefone || !cidade || !estado) {
      return res.status(400).json({
        error: 'Campos obrigatórios: nome, telefone, cidade, estado',
      });
    }

    const score = calcularScore({ veiculo, origem, observacoes, utm_source });
    const classificacao = classificarLead(score);

    // Cria o lead
    const lead = await prisma.lead.create({
      data: {
        nome, telefone, cidade, estado,
        veiculo, origem, observacoes,
        utm_source, utm_medium, utm_campaign, utm_content, ga_client_id,
        score_qualificacao: score,
        classificacao,
        status: 'novo',
      },
    });

    // Registra histórico inicial
    await prisma.leadHistorico.create({
      data: {
        lead_id: lead.id,
        status_de: '',
        status_para: 'novo',
        notas: 'Lead criado via landing page',
      },
    });

    // Distribui para a equipe
    const resultado = await distribuirLead();

    if (resultado) {
      const { vendedor, metodo } = resultado;

      // Cria atribuição
      await prisma.atribuicao.create({
        data: {
          lead_id: lead.id,
          vendedor_id: vendedor.id,
          metodo,
        },
      });

      // Atualiza status do lead
      await prisma.lead.update({
        where: { id: lead.id },
        data: { status: 'atribuido' },
      });

      await prisma.leadHistorico.create({
        data: {
          lead_id: lead.id,
          status_de: 'novo',
          status_para: 'atribuido',
          notas: `Atribuído a ${vendedor.nome} via critério: ${metodo}`,
        },
      });

      return res.status(201).json({
        lead: { ...lead, status: 'atribuido', score_qualificacao: score, classificacao },
        atribuicao: {
          vendedor: { id: vendedor.id, nome: vendedor.nome, email: vendedor.email },
          metodo,
        },
      });
    }

    // Nenhum vendedor disponível – lead fica na fila
    res.status(201).json({
      lead,
      atribuicao: null,
      aviso: 'Nenhum vendedor disponível no momento. Lead na fila.',
    });
  } catch (error) {
    console.error('Erro ao criar lead:', error);
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
});

/**
 * GET /leads
 * Lista leads com filtros opcionais.
 * Query params: status, cidade, estado, vendedor_id, page, limit
 */
app.get('/leads', async (req, res) => {
  try {
    const {
      status, cidade, estado, classificacao, vendedor_id,
      page = 1, limit = 20,
    } = req.query;

    const where = {};
    if (status) {
      where.status = status;
    } else if (req.query.hide_converted === 'true') {
      where.status = { not: 'convertido' };
    }
    if (cidade) where.cidade = { contains: cidade, mode: 'insensitive' };
    if (estado) where.estado = estado;
    if (classificacao) where.classificacao = classificacao;

    if (vendedor_id) {
      where.atribuicoes = {
        some: { vendedor_id, ativo: true },
      };
    }

    const [leads, total] = await Promise.all([
      prisma.lead.findMany({
        where,
        include: {
          atribuicoes: {
            where: { ativo: true },
            include: { vendedor: { select: { id: true, nome: true, email: true } } },
          },
        },
        orderBy: { created_at: 'desc' },
        skip: (Number(page) - 1) * Number(limit),
        take: Number(limit),
      }),
      prisma.lead.count({ where }),
    ]);

    res.json({ leads, total, page: Number(page), pages: Math.ceil(total / Number(limit)) });
  } catch (error) {
    console.error('Erro ao listar leads:', error);
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
});

/**
 * GET /leads/all
 * Retorna todos os leads recebidos (sem paginação).
 */
app.get('/leads/all', async (req, res) => {
  try {
    const leads = await prisma.lead.findMany({
      include: {
        atribuicoes: {
          where: { ativo: true },
          include: { vendedor: { select: { id: true, nome: true, email: true } } },
        },
      },
      orderBy: { created_at: 'desc' },
    });

    res.json({ leads, total: leads.length });
  } catch (error) {
    console.error('Erro ao listar todos os leads:', error);
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
});

/**
 * GET /leads/:id
 * Detalhes de um lead com histórico completo.
 */
app.get('/leads/:id', async (req, res) => {
  try {
    const lead = await prisma.lead.findUnique({
      where: { id: req.params.id },
      include: {
        atribuicoes: {
          include: { vendedor: true },
          orderBy: { data_atribuicao: 'desc' },
        },
        historico: { orderBy: { created_at: 'asc' } },
      },
    });
    if (!lead) return res.status(404).json({ error: 'Lead não encontrado' });
    res.json(lead);
  } catch (error) {
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
});

/**
 * PUT /leads/:id/status
 * Atualiza status do lead e registra no histórico.
 * Body: { status, notas }
 */
app.put('/leads/:id/status', async (req, res) => {
  try {
    const { status, notas } = req.body;
    const statusValidos = ['novo', 'atribuido', 'em_contato', 'follow_up', 'convertido', 'perdido'];

    if (!statusValidos.includes(status)) {
      return res.status(400).json({ error: `Status inválido. Use: ${statusValidos.join(', ')}` });
    }

    const leadAtual = await prisma.lead.findUnique({ where: { id: req.params.id } });
    if (!leadAtual) return res.status(404).json({ error: 'Lead não encontrado' });

    const atualizado = await prisma.lead.update({
      where: { id: req.params.id },
      data: {
        status,
        data_ultimo_contato: ['em_contato', 'follow_up', 'convertido', 'perdido'].includes(status)
          ? new Date()
          : undefined,
        data_primeiro_contato:
          status === 'em_contato' && !leadAtual.data_primeiro_contato
            ? new Date()
            : undefined,
      },
    });

    await prisma.leadHistorico.create({
      data: {
        lead_id: req.params.id,
        status_de: leadAtual.status,
        status_para: status,
        notas,
      },
    });

    res.json(atualizado);
  } catch (error) {
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
});

/**
 * POST /leads/:id/reatribuir
 * Reatribui um lead manualmente a outro vendedor.
 * Body: { vendedor_id, motivo }
 */
app.post('/leads/:id/reatribuir', async (req, res) => {
  try {
    const { vendedor_id, motivo } = req.body;

    const [lead, vendedor] = await Promise.all([
      prisma.lead.findUnique({ where: { id: req.params.id } }),
      prisma.vendedor.findUnique({ where: { id: vendedor_id } }),
    ]);

    if (!lead) return res.status(404).json({ error: 'Lead não encontrado' });
    if (!vendedor) return res.status(404).json({ error: 'Vendedor não encontrado' });

    // Desativa atribuição anterior
    await prisma.atribuicao.updateMany({
      where: { lead_id: req.params.id, ativo: true },
      data: { ativo: false },
    });

    // Cria nova atribuição
    const atribuicao = await prisma.atribuicao.create({
      data: { lead_id: req.params.id, vendedor_id, metodo: 'manual' },
    });

    await prisma.leadHistorico.create({
      data: {
        lead_id: req.params.id,
        status_de: lead.status,
        status_para: 'atribuido',
        notas: `Reatribuído a ${vendedor.nome}. Motivo: ${motivo || 'não informado'}`,
      },
    });

    res.json({ atribuicao, vendedor: { id: vendedor.id, nome: vendedor.nome } });
  } catch (error) {
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
});

/**
 * DELETE /leads/:id
 * Exclui o lead e seu histórico/atribuições.
 */
app.delete('/leads/:id', async (req, res) => {
  try {
    const leadId = req.params.id;
    await prisma.leadHistorico.deleteMany({ where: { lead_id: leadId } });
    await prisma.atribuicao.deleteMany({ where: { lead_id: leadId } });
    await prisma.lead.delete({ where: { id: leadId } });
    res.json({ success: true });
  } catch (error) {
    console.error('Erro ao excluir lead:', error);
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
});

// ============================================================
//  EQUIPE COMERCIAL
// ============================================================

/** GET /equipe – Lista vendedores */
app.get('/equipe', async (req, res) => {
  try {
    const vendedores = await prisma.vendedor.findMany({
      where: req.query.ativo !== undefined ? { ativo: req.query.ativo === 'true' } : {},
      include: {
        atribuicoes: {
          where: { ativo: true },
          select: { lead_id: true, data_atribuicao: true },
        },
      },
      orderBy: { nome: 'asc' },
    });
    res.json(vendedores);
  } catch (error) {
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
});

/** POST /equipe – Cria vendedor */
app.post('/equipe', async (req, res) => {
  try {
    const { nome, email, telefone, cidades_atendidas = [], estados_atendidos = [], max_leads_dia = 20 } = req.body;
    if (!nome || !email) return res.status(400).json({ error: 'nome e email são obrigatórios' });

    const vendedor = await prisma.vendedor.create({
      data: { nome, email, telefone, cidades_atendidas, estados_atendidos, max_leads_dia },
    });
    res.status(201).json(vendedor);
  } catch (error) {
    if (error.code === 'P2002') return res.status(409).json({ error: 'E-mail já cadastrado' });
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
});

/** PUT /equipe/:id – Atualiza vendedor (campos opcionais) */
app.put('/equipe/:id', async (req, res) => {
  try {
    const {
      nome, email, telefone, cidades_atendidas, estados_atendidos, max_leads_dia, ativo,
    } = req.body;
    const data = {};
    if (nome !== undefined) data.nome = nome;
    if (email !== undefined) data.email = email;
    if (telefone !== undefined) data.telefone = telefone;
    if (cidades_atendidas !== undefined) data.cidades_atendidas = cidades_atendidas;
    if (estados_atendidos !== undefined) data.estados_atendidos = estados_atendidos;
    if (max_leads_dia !== undefined) data.max_leads_dia = max_leads_dia;
    if (ativo !== undefined) data.ativo = ativo;

    if (Object.keys(data).length === 0) {
      return res.status(400).json({ error: 'Nenhum campo para atualizar' });
    }

    const vendedor = await prisma.vendedor.update({
      where: { id: req.params.id },
      data,
    });
    res.json(vendedor);
  } catch (error) {
    if (error.code === 'P2002') return res.status(409).json({ error: 'E-mail já cadastrado' });
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
});

/** DELETE /equipe/:id – Remove vendedor */
app.delete('/equipe/:id', async (req, res) => {
  try {
    await prisma.atribuicao.deleteMany({ where: { vendedor_id: req.params.id } });
    await prisma.vendedor.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
});

// ============================================================
//  RELATÓRIOS
// ============================================================

/**
 * GET /relatorios/semanal
 * Relatório semanal de performance da equipe.
 * Query param: semana_inicio (ISO date, padrão = segunda-feira desta semana)
 */
app.get('/relatorios/semanal', async (req, res) => {
  try {
    // Define janela semanal
    const hoje = new Date();
    const diaSemana = hoje.getDay(); // 0=Dom, 1=Seg...
    const diasAteSeg = diaSemana === 0 ? 6 : diaSemana - 1;
    const inicioSemana = req.query.semana_inicio
      ? new Date(req.query.semana_inicio)
      : new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate() - diasAteSeg);
    const fimSemana = new Date(inicioSemana);
    fimSemana.setDate(fimSemana.getDate() + 7);

    // Leads da semana
    const leads = await prisma.lead.findMany({
      where: { created_at: { gte: inicioSemana, lt: fimSemana } },
      include: {
        atribuicoes: {
          where: { ativo: true },
          include: { vendedor: { select: { id: true, nome: true } } },
        },
      },
    });

    // Agrupamentos
    const totalLeads = leads.length;
    const porStatus = {};
    const porVendedor = {};
    const porCidade = {};
    const porClassificacao = { frio: 0, morno: 0, quente: 0 };

    for (const lead of leads) {
      // Por status
      porStatus[lead.status] = (porStatus[lead.status] || 0) + 1;

      // Por classificação
      if (porClassificacao[lead.classificacao] !== undefined) {
        porClassificacao[lead.classificacao]++;
      }

      // Por cidade
      const cidade = lead.cidade || 'Não informado';
      porCidade[cidade] = (porCidade[cidade] || 0) + 1;

      // Por vendedor
      const atribuicao = lead.atribuicoes[0];
      if (atribuicao?.vendedor) {
        const vid = atribuicao.vendedor.id;
        if (!porVendedor[vid]) {
          porVendedor[vid] = {
            id: vid,
            nome: atribuicao.vendedor.nome,
            total: 0,
            convertidos: 0,
            em_contato: 0,
            follow_up: 0,
            perdidos: 0,
          };
        }
        porVendedor[vid].total++;
        if (lead.status === 'convertido') porVendedor[vid].convertidos++;
        if (lead.status === 'em_contato') porVendedor[vid].em_contato++;
        if (lead.status === 'follow_up') porVendedor[vid].follow_up++;
        if (lead.status === 'perdido') porVendedor[vid].perdidos++;
      }
    }

    // Taxa de conversão geral
    const convertidos = porStatus['convertido'] || 0;
    const taxaConversao = totalLeads > 0 ? ((convertidos / totalLeads) * 100).toFixed(1) : '0.0';

    // Aguardando follow-up
    const aguardandoFollowUp = (porStatus['follow_up'] || 0) + (porStatus['atribuido'] || 0);

    // Performance por vendedor com taxa de conversão individual
    const rankingVendedores = Object.values(porVendedor)
      .map((v) => ({
        ...v,
        taxa_conversao: v.total > 0 ? ((v.convertidos / v.total) * 100).toFixed(1) + '%' : '0%',
      }))
      .sort((a, b) => b.convertidos - a.convertidos);

    res.json({
      periodo: {
        inicio: inicioSemana.toISOString().split('T')[0],
        fim: new Date(fimSemana.getTime() - 1).toISOString().split('T')[0],
      },
      resumo: {
        total_leads: totalLeads,
        aguardando_follow_up: aguardandoFollowUp,
        ja_contatados: (porStatus['em_contato'] || 0) + (porStatus['follow_up'] || 0) + convertidos,
        convertidos,
        perdidos: porStatus['perdido'] || 0,
        nao_atribuidos: porStatus['novo'] || 0,
        taxa_conversao: taxaConversao + '%',
      },
      por_status: porStatus,
      por_classificacao: porClassificacao,
      por_cidade: porCidade,
      ranking_vendedores: rankingVendedores,
    });
  } catch (error) {
    console.error('Erro no relatório:', error);
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
});

/**
 * GET /relatorios/performance
 * Visão geral de todos os tempos + comparativo de períodos.
 */
app.get('/relatorios/performance', async (req, res) => {
  try {
    const dias = Number(req.query.dias) || 30;
    const desde = new Date();
    desde.setDate(desde.getDate() - dias);

    const [
      totalGeral,
      leadsPeriodo,
      vendedores,
    ] = await Promise.all([
      prisma.lead.count(),
      prisma.lead.groupBy({
        by: ['status'],
        where: { created_at: { gte: desde } },
        _count: { _all: true },
      }),
      prisma.vendedor.findMany({
        where: { ativo: true },
        include: {
          atribuicoes: {
            where: { data_atribuicao: { gte: desde }, ativo: true },
            include: { lead: { select: { status: true, classificacao: true } } },
          },
        },
      }),
    ]);

    const statusMap = {};
    for (const row of leadsPeriodo) {
      statusMap[row.status] = row._count._all;
    }

    const metricas_vendedores = vendedores.map((v) => {
      const atribuicoes = v.atribuicoes;
      const total = atribuicoes.length;
      const convertidos = atribuicoes.filter((a) => a.lead.status === 'convertido').length;
      const quentes = atribuicoes.filter((a) => a.lead.classificacao === 'quente').length;
      return {
        id: v.id,
        nome: v.nome,
        email: v.email,
        leads_no_periodo: total,
        convertidos,
        quentes,
        taxa_conversao: total > 0 ? ((convertidos / total) * 100).toFixed(1) + '%' : '0%',
        cidades_atendidas: v.cidades_atendidas,
      };
    });

    res.json({
      periodo_dias: dias,
      total_leads_geral: totalGeral,
      no_periodo: statusMap,
      metricas_vendedores,
    });
  } catch (error) {
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
});

// ============================================================
//  ANALYTICS – Endpoint para receber eventos do frontend
//  (complementa Google Analytics / Hotjar)
// ============================================================

/**
 * POST /analytics/evento
 * Registra eventos customizados de conversão vindos da LP.
 * Body: { tipo, lead_id, payload }
 * tipos: 'form_visualizado' | 'form_iniciado' | 'form_submetido' | 'whatsapp_clicado'
 */
app.post('/analytics/evento', async (req, res) => {
  try {
    const { tipo, lead_id, payload } = req.body;
    // Por ora apenas loga; pode ser enviado ao GA4 Measurement Protocol
    console.log('[ANALYTICS]', new Date().toISOString(), tipo, lead_id, payload);
    // Futuro: enviar ao GA4 via Measurement Protocol
    // await enviarEventoGA4({ tipo, lead_id, payload });
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
});

// ============================================================
//  INICIALIZAÇÃO
// ============================================================

const PORT = process.env.PORT || 8080;

async function startServer() {
  try {
    await prisma.$connect();
    console.log('✅ Conectado ao banco de dados Supabase');
    app.listen(PORT, () => {
      console.log(`🚀 AEG API v2.0 rodando na porta ${PORT}`);
      console.log(`   Endpoints disponíveis:`);
      console.log(`   POST   /leads`);
      console.log(`   GET    /leads`);
      console.log(`   GET    /leads/:id`);
      console.log(`   PUT    /leads/:id/status`);
      console.log(`   POST   /leads/:id/reatribuir`);
      console.log(`   GET    /equipe`);
      console.log(`   POST   /equipe`);
      console.log(`   PUT    /equipe/:i`);
      console.log(`   GET    /relatorios/semanal`);
      console.log(`   GET    /relatorios/performance`);
      console.log(`   POST   /analytics/evento`);
    });
  } catch (error) {
    console.error('❌ Erro ao conectar ao banco:', error);
    process.exit(1);
  }
}

startServer();