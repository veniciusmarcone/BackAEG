const { createClient } = require('@supabase/supabase-js');

// Configuração do Supabase (necessita estar no seu .env)
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY; // Use Service Role Key aqui (mais seguro para realtime)

let leadsChannel = null;

function setupRealtimeListener(app) {
  if (!supabaseUrl || !supabaseServiceKey) {
    console.warn('⚠️ SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY não definidos. Realtime Listener não iniciado.');
    return;
  }

  // Cliente Supabase com Service Role (necessário para realtime em produção)
  const supabase = createClient(supabaseUrl, supabaseServiceKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false
    }
  });

  leadsChannel = supabase
    .channel('leads-inserts') // nome do canal (pode ser qualquer coisa)
    .on(
      'postgres_changes',
      {
        event: 'INSERT', // só novos leads
        schema: 'public',
        table: 'leads'
        // Se quiser filtrar no futuro: filter: 'status=eq.novo'
      },
      (payload) => {
        console.log('✅ Novo Lead recebido via Realtime!');
        console.log('Payload completo:', payload);

        const newLead = payload.new; // Aqui está TODOS os dados do lead

        // Aqui você chama sua lógica principal (rota interna, serviço, etc.)
        handleNewLead(newLead);
      }
    )
    .subscribe((status, err) => {
      if (err) console.error('Erro ao subscribe no realtime:', err);
      console.log('Realtime status para leads:', status);
    });

  // Criação de uma nova rota na estrutura do projeto
  app.get('/webhook/leads/health', (req, res) => {
    res.json({ status: 'ok', listener: 'leads realtime ativo' });
  });

  console.log('Escutando novos leads na tabela public.leads via Realtime...');
}

// Função que processa o novo lead (aqui você coloca sua lógica)
async function handleNewLead(lead) {
  try {
    console.log(`Processando lead ID: ${lead.id} - Nome: ${lead.nome}`);

    // Exemplo: enviar para outra API, WhatsApp, CRM, etc.
    // await fetch('https://sua-api-externa.com/webhook/lead', {
    //   method: 'POST',
    //   headers: { 'Content-Type': 'application/json' },
    //   body: JSON.stringify(lead)
    // });

    // Ou chamar outra função interna sua
    // await processarLeadNoCRM(lead);

  } catch (error) {
    console.error('Erro ao processar novo lead:', error);
    // Aqui você pode salvar em uma tabela de erros se quiser retry
  }
}

module.exports = {
  setupRealtimeListener
};
