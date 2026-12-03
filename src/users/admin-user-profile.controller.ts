import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { AdminUserProfileService } from './admin-user-profile.service';

@UseGuards(AuthGuard('admin-jwt'))
@Controller('users/admin-profile')
export class AdminUserProfileController {
  constructor(private readonly profiles: AdminUserProfileService) {}

  @Post('search')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  search(@Body() body: unknown) {
    return this.profiles.search(body);
  }

  @Get('events')
  @Header('Cache-Control', 'no-store')
  eventStats(@Query('from') from: string, @Query('to') to: string) {
    return this.profiles.eventStats(from, to);
  }

  @Get('events/users')
  @Header('Cache-Control', 'no-store')
  eventRanking(
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('event') event?: string,
    @Query('page') page?: string,
  ) {
    return this.profiles.eventRanking(from, to, event, page);
  }

  @Get(':id/tables/:key')
  @Header('Cache-Control', 'no-store')
  getDataset(
    @Param('id', ParseIntPipe) id: number,
    @Param('key') key: string,
    @Query('page') page?: string,
  ) {
    return this.profiles.records(id, key, page);
  }

  @Get(':id/activity')
  @Header('Cache-Control', 'no-store')
  activity(
    @Param('id', ParseIntPipe) id: number,
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    return this.profiles.activity(id, from, to);
  }

  @Get(':id/activity/logs')
  @Header('Cache-Control', 'no-store')
  activityLogs(
    @Param('id', ParseIntPipe) id: number,
    @Query('date') date: string,
    @Query('mode') mode = 'main',
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.profiles.activityLogs(id, date, mode, page, limit);
  }

  @Get(':id/activity/logs/:logId')
  @Header('Cache-Control', 'no-store')
  activityLogDetail(
    @Param('id', ParseIntPipe) id: number,
    @Param('logId') logId: string,
    @Query('date') date: string,
  ) {
    return this.profiles.activityLogDetail(id, date, logId);
  }
}
