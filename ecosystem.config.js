module.exports = {
  apps: [
    {
      name: 'wordpress-embedding',
      script: 'server.js',
      cwd: '/home/tan/chatbot_v2/wordpress_embedding',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '500M',
      env: {
        NODE_ENV: 'production',
        PORT: '8003',
        HOST: '127.0.0.1'
      }
    }
  ]
};
