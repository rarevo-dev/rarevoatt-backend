import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from './app.module';
import { LateInterceptor } from './common/late.interceptor';
import { NestExpressApplication } from '@nestjs/platform-express';

async function bootstrap() {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 24) throw new Error('JWT_SECRET must be set (24+ chars)');
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // Requests come through the Caddy proxy on the Docker network: read the real client IP from X-Forwarded-For (office WiFi check).
  app.set('trust proxy', 'loopback, uniquelocal');
  app.enableCors({ origin: (process.env.CORS_ORIGIN || '').split(',').filter(Boolean).concat(['http://localhost:3000']), credentials: true });
  app.useGlobalPipes(new ValidationPipe({ transform: true }));
  app.useGlobalInterceptors(new LateInterceptor());
  app.setGlobalPrefix('api', { exclude: ['health'] });
  await app.listen(+(process.env.PORT || 4000));
}
bootstrap();
