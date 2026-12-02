import { Body, Controller, Logger, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { User, UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { redactError } from '../common/logging/redact-error';
import { AssistantService } from './assistant.service';
import { ChatRequestDto } from './dto/chat.dto';

/**
 * PO-SEAT-4: the fixed message a person sees when an assistant turn fails.
 * The raw error (which can carry the Brigade URL, status detail or a stack)
 * goes to the server log only, redacted, and is never returned to the client.
 */
export const ASSISTANT_CHAT_FAILED =
  'The assistant could not be reached. Please try again in a moment.';

/**
 * PO-ASSIST-COST-1: every chat turn burns server-side Brigade inference on the
 * instance key. Portal CLIENTs (the VIEWER identity) must not be able to spend
 * it, so the route uses the same roles decorator/guard pattern the other
 * member-only controllers use: CLIENT gets 403, STAFF and above work.
 */
const MEMBER_ROLES = [UserRole.STAFF, UserRole.MANAGER, UserRole.ADMIN];

@ApiTags('assistant')
@ApiBearerAuth()
@Controller('assistant')
export class AssistantController {
  private readonly logger = new Logger(AssistantController.name);

  constructor(private readonly assistant: AssistantService) {}

  @Post('chat')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...MEMBER_ROLES)
  @ApiOperation({ summary: 'Send a chat message to the Project Ops Assistant.' })
  async chat(@Req() req: Request, @Body() body: ChatRequestDto) {
    const user = req.user as User;
    try {
      const result = await this.assistant.chat(user, body);
      return result;
    } catch (err) {
      // Fixed message to the person; the raw error stays in the log (redacted).
      this.logger.error(`assistant chat failed for ${user.email}: ${redactError(err)}`);
      return { content: '', error: ASSISTANT_CHAT_FAILED };
    }
  }
}
