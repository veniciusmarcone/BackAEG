const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function check() {
  const sellers = await prisma.vendedor.findMany({
    include: {
      atribuicoes: { where: { ativo: true } }
    }
  });
  console.log('Sellers:', JSON.stringify(sellers, null, 2));

  const newLeads = await prisma.lead.count({ where: { status: 'novo' } });
  console.log('New Leads:', newLeads);

  const assignedLeads = await prisma.lead.count({ where: { status: 'atribuido' } });
  console.log('Assigned Leads:', assignedLeads);
}

check().catch(console.error).finally(() => prisma.$disconnect());
