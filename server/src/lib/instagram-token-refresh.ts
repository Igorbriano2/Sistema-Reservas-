import cron, { type ScheduledTask } from "node-cron";
import { and, eq } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { instagramConnections } from "../db/schema/index.js";
import { env } from "../config/env.js";
import { decrypt, encrypt } from "./crypto.js";
import { InstagramAuthError, renovarTokenInstagram } from "./instagram-api.js";

// O token de longa duracao do Instagram vale 60 dias e some sozinho depois disso (o
// agente fica mudo ate alguem reconectar). A Meta so deixa renovar um token que
// ainda e valido e tem 24h+, entao renovamos bem antes: a cada 15 dias, com o cron
// diario tentando de novo no dia seguinte se uma tentativa falhar.
const RENOVAR_APOS_DIAS = 15;
const DIA_MS = 24 * 60 * 60 * 1000;

export interface ResultadoRenovacao {
  renovadas: number;
  puladas: number;
  falhas: number;
}

export async function renovarTokensDoInstagram(db: Database, agora = new Date()): Promise<ResultadoRenovacao> {
  const resultado: ResultadoRenovacao = { renovadas: 0, puladas: 0, falhas: 0 };
  if (!env.TOKEN_ENCRYPTION_KEY) {
    console.warn("[instagram-token] TOKEN_ENCRYPTION_KEY nao configurada - renovacao pulada");
    return resultado;
  }

  const conexoes = await db.select().from(instagramConnections).where(eq(instagramConnections.status, "ativo"));

  for (const conexao of conexoes) {
    const idadeMs = conexao.tokenRenovadoEm ? agora.getTime() - conexao.tokenRenovadoEm.getTime() : Infinity;
    if (idadeMs < RENOVAR_APOS_DIAS * DIA_MS) {
      resultado.puladas += 1;
      continue;
    }

    try {
      const atual = decrypt(conexao.accessTokenEncrypted, env.TOKEN_ENCRYPTION_KEY);
      const { accessToken, expiraEmSegundos } = await renovarTokenInstagram(atual);
      await db
        .update(instagramConnections)
        .set({
          accessTokenEncrypted: encrypt(accessToken, env.TOKEN_ENCRYPTION_KEY),
          tokenRenovadoEm: agora,
          tokenExpiraEm: new Date(agora.getTime() + expiraEmSegundos * 1000),
        })
        .where(and(eq(instagramConnections.id, conexao.id), eq(instagramConnections.status, "ativo")));
      resultado.renovadas += 1;
      console.log(`[instagram-token] token da conexao ${conexao.id} renovado`);
    } catch (err) {
      resultado.falhas += 1;
      if (err instanceof InstagramAuthError) {
        // Ja venceu/foi revogado: nao tem renovacao possivel, so reconectando - marca
        // como expirada pro painel mostrar o aviso (mesmo efeito de instagram-notify.ts).
        await db.update(instagramConnections).set({ status: "expirada" }).where(eq(instagramConnections.id, conexao.id));
      }
      // Qualquer outro erro (ex: token com menos de 24h) so tenta de novo amanha.
      console.error(`[instagram-token] falha ao renovar a conexao ${conexao.id}:`, err);
    }
  }
  return resultado;
}

let tarefaAgendada: ScheduledTask | null = null;

export function iniciarRenovacaoDoTokenDoInstagram(db: Database): void {
  if (tarefaAgendada) return;
  const executar = () =>
    renovarTokensDoInstagram(db).catch((err) => {
      console.error("[instagram-token] falha na rotina de renovacao:", err);
    });
  tarefaAgendada = cron.schedule(env.INSTAGRAM_TOKEN_REFRESH_CRON, executar);
  // Tambem na subida: recupera um dia perdido por deploy/reinicio.
  void executar();
}

export function pararRenovacaoDoTokenDoInstagram(): void {
  tarefaAgendada?.stop();
  tarefaAgendada = null;
}
