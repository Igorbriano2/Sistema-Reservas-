import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { instagramConnections } from "../src/db/schema/index.js";
import { decrypt } from "../src/lib/crypto.js";
import { closeDb, criarEmpresaComAdmin, truncateAll } from "./helpers/db.js";
import { criarConexaoInstagram } from "./helpers/fixtures.js";

vi.mock("../src/lib/instagram-api.js", async () => {
  const real = await vi.importActual<typeof import("../src/lib/instagram-api.js")>("../src/lib/instagram-api.js");
  return { ...real, renovarTokenInstagram: vi.fn() };
});

const { renovarTokenInstagram, InstagramAuthError } = await import("../src/lib/instagram-api.js");
const { renovarTokensDoInstagram } = await import("../src/lib/instagram-token-refresh.js");

const DIA_MS = 24 * 60 * 60 * 1000;

beforeEach(async () => {
  await truncateAll();
  vi.mocked(renovarTokenInstagram).mockReset();
});

afterAll(async () => {
  await closeDb();
});

async function buscar(id: string) {
  const [c] = await db.select().from(instagramConnections).where(eq(instagramConnections.id, id));
  return c;
}

describe("Renovacao automatica do token do Instagram", () => {
  it("renova a conexao que nunca foi renovada, regrava o token cifrado e a data de expiracao", async () => {
    const { empresa, unidade } = await criarEmpresaComAdmin();
    const conexao = await criarConexaoInstagram(empresa.id, unidade.id, "ig-conta-r1");
    vi.mocked(renovarTokenInstagram).mockResolvedValue({ accessToken: "token-novo", expiraEmSegundos: 5_183_944 });

    const agora = new Date("2026-12-10T03:30:00Z");
    const resultado = await renovarTokensDoInstagram(db, agora);

    expect(resultado).toEqual({ renovadas: 1, puladas: 0, falhas: 0 });
    const atualizada = await buscar(conexao.id);
    expect(decrypt(atualizada.accessTokenEncrypted, process.env.TOKEN_ENCRYPTION_KEY!)).toBe("token-novo");
    expect(atualizada.tokenRenovadoEm?.toISOString()).toBe(agora.toISOString());
    expect(atualizada.tokenExpiraEm?.getTime()).toBe(agora.getTime() + 5_183_944 * 1000);
    expect(atualizada.status).toBe("ativo");
  });

  it("pula a conexao renovada ha menos de 15 dias e renova a de 15 dias ou mais", async () => {
    const { empresa, unidade } = await criarEmpresaComAdmin();
    const recente = await criarConexaoInstagram(empresa.id, unidade.id, "ig-conta-r2");
    const agora = new Date("2026-12-10T03:30:00Z");
    await db.update(instagramConnections).set({ tokenRenovadoEm: new Date(agora.getTime() - 14 * DIA_MS) }).where(eq(instagramConnections.id, recente.id));
    vi.mocked(renovarTokenInstagram).mockResolvedValue({ accessToken: "token-novo", expiraEmSegundos: 100 });

    expect(await renovarTokensDoInstagram(db, agora)).toEqual({ renovadas: 0, puladas: 1, falhas: 0 });
    expect(renovarTokenInstagram).not.toHaveBeenCalled();

    await db.update(instagramConnections).set({ tokenRenovadoEm: new Date(agora.getTime() - 15 * DIA_MS) }).where(eq(instagramConnections.id, recente.id));
    expect(await renovarTokensDoInstagram(db, agora)).toEqual({ renovadas: 1, puladas: 0, falhas: 0 });
  });

  it("marca como expirada quando a Meta rejeita o token (ja venceu), sem tocar no token", async () => {
    const { empresa, unidade } = await criarEmpresaComAdmin();
    const conexao = await criarConexaoInstagram(empresa.id, unidade.id, "ig-conta-r3");
    const antes = (await buscar(conexao.id)).accessTokenEncrypted;
    vi.mocked(renovarTokenInstagram).mockRejectedValue(new InstagramAuthError("token expirado"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await renovarTokensDoInstagram(db)).toEqual({ renovadas: 0, puladas: 0, falhas: 1 });
    const depois = await buscar(conexao.id);
    expect(depois.status).toBe("expirada");
    expect(depois.accessTokenEncrypted).toBe(antes);
  });

  it("mantem a conexao ativa num erro generico (ex: token com menos de 24h) pra tentar de novo amanha", async () => {
    const { empresa, unidade } = await criarEmpresaComAdmin();
    const conexao = await criarConexaoInstagram(empresa.id, unidade.id, "ig-conta-r4");
    vi.mocked(renovarTokenInstagram).mockRejectedValue(new Error("token muito novo"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await renovarTokensDoInstagram(db)).toEqual({ renovadas: 0, puladas: 0, falhas: 1 });
    const depois = await buscar(conexao.id);
    expect(depois.status).toBe("ativo");
    expect(depois.tokenRenovadoEm).toBeNull();
  });

  it("ignora conexoes que ja estao expiradas", async () => {
    const { empresa, unidade } = await criarEmpresaComAdmin();
    const conexao = await criarConexaoInstagram(empresa.id, unidade.id, "ig-conta-r5");
    await db.update(instagramConnections).set({ status: "expirada" }).where(eq(instagramConnections.id, conexao.id));

    expect(await renovarTokensDoInstagram(db)).toEqual({ renovadas: 0, puladas: 0, falhas: 0 });
    expect(renovarTokenInstagram).not.toHaveBeenCalled();
  });
});
