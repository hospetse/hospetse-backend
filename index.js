// Em produção (Railway) as variáveis vêm do ambiente e não existe .env
try {
    process.loadEnvFile('.env');
} catch {
    // sem .env: segue com as variáveis do ambiente
}
const { default: app } = await import('./src/app.js');
const { attachChat } = await import('./src/conversations/chat-socket.js');
const { startPenaltyJob } = await import('./src/admin/penalty-job.js');

const port = process.env.PORT;

const server = app.listen(port, () => {
    console.log(`App listening on port ${port}`);
});
// Conexão parada fica aberta até 65 s (o padrão do Node é 5 s). Quem reaproveita a conexão (proxy do Railway, App, k6)
// fecha antes do servidor, e a requisição não cai numa conexão que acabou de ser fechada ("connection reset", #579)
server.keepAliveTimeout = 65000;
// Precisa ser maior que o keepAliveTimeout, como pede a documentação do Node
server.headersTimeout = 66000;
// Chat em tempo real (#551): na mesma porta, pelo "Upgrade: websocket" em /ws
attachChat(server);
// Fim automático das suspensões vencidas (#415)
startPenaltyJob();
